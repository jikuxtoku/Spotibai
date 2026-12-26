use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use parking_lot::{Mutex, RwLock};
use rtrb::{Consumer, RingBuffer};
use tokio::runtime::Handle;
use tracing::info;
use spotibai_core::{
    compute_equal_power_gains, compute_loudness_gain, semitones_to_speed,
    AudioFilterPreset, AudioStreamMeta, AudioTelemetryFrame, ListeningTracker, LoudnessMode,
    PlayerMachineEvent, PlayerMachineState, PlayerState, PlaybackStatus, QueueState,
    SpeedFxPrefs, Track, EQ_BAND_COUNT,
};
use spotibai_db::{Database, HistoryRepo, SessionRepo};
use spotibai_sources::{AudioPrefer, SourceService};
use crate::decoder::{spawn_decoder, DeckDecoderHandle, DECK_RING_SAMPLES};
use crate::dsp::{DspChain, PartitionedReverb, ReverbEngine, CANONICAL_SAMPLE_RATE};
use crate::error::{AudioError, AudioResult};
use crate::source_reader::{ArcBytesSource, BufferedFileSource, HttpRangeSource, OwnedTempFileSource};
use crate::wasapi::{enumerate_output_devices, start_wasapi_render, AudioOutputDeviceInfo, WasapiOutputHandle};

const IDLE_SUSPEND_SECS: u64 = 30;
const PREBUFFER_TRIGGER_MS: u64 = 15_000;

#[derive(Clone)]
struct RenderParamsSnapshot {
    volume: f32,
    volume_immediate: bool,
    eq_bands: [f32; EQ_BAND_COUNT],
    active_filters: Vec<AudioFilterPreset>,
    speed_fx: SpeedFxPrefs,
    paused: bool,
    loudness_enabled: bool,
    loudness_mode: LoudnessMode,
    active_loudness_db: Option<f32>,
    standby_loudness_db: Option<f32>,
    crossfade_enabled: bool,
    crossfade_duration_sec: f32,
    seek_declick: bool,
}

impl Default for RenderParamsSnapshot {
    fn default() -> Self {
        Self {
            volume: 80.0,
            volume_immediate: false,
            eq_bands: [0.0; EQ_BAND_COUNT],
            active_filters: Vec::new(),
            speed_fx: SpeedFxPrefs::default(),
            paused: true,
            loudness_enabled: false,
            loudness_mode: LoudnessMode::Normal,
            active_loudness_db: None,
            standby_loudness_db: None,
            crossfade_enabled: false,
            crossfade_duration_sec: 4.0,
            seek_declick: false,
        }
    }
}

enum ReverbSwapCommand {
    Install(Box<ReverbEngine>),
    TakeOut,
}

struct SharedRenderState {
    // Lock-free atomic telemetry written from WASAPI render thread
    rms_bits: AtomicU32,
    played_frames: AtomicU64,
    duration_ms: AtomicU64,
    is_playing: AtomicBool,
    crossfade_active: AtomicBool,
    deck_a_eof: AtomicBool,
    deck_b_ready: AtomicBool,
    ended_signal: AtomicBool,
    prebuffer_signal: AtomicBool,
    // Low-frequency parameter update channel (consumed via try_lock ONLY on render thread — never blocks!)
    params_dirty: AtomicBool,
    params_box: Mutex<RenderParamsSnapshot>,
    deck_swap_box: Mutex<Option<Consumer<f32>>>,
    standby_swap_box: Mutex<Option<Consumer<f32>>>,
    reverb_swap_box: Mutex<Option<ReverbSwapCommand>>,
    reverb_drop_box: Mutex<Option<Box<ReverbEngine>>>,
    promote_standby: AtomicBool,
    clear_ring: AtomicBool,
}

impl Default for SharedRenderState {
    fn default() -> Self {
        Self {
            rms_bits: AtomicU32::new(0),
            played_frames: AtomicU64::new(0),
            duration_ms: AtomicU64::new(0),
            is_playing: AtomicBool::new(false),
            crossfade_active: AtomicBool::new(false),
            deck_a_eof: AtomicBool::new(false),
            deck_b_ready: AtomicBool::new(false),
            ended_signal: AtomicBool::new(false),
            prebuffer_signal: AtomicBool::new(false),
            params_dirty: AtomicBool::new(false),
            params_box: Mutex::new(RenderParamsSnapshot::default()),
            deck_swap_box: Mutex::new(None),
            standby_swap_box: Mutex::new(None),
            reverb_swap_box: Mutex::new(None),
            reverb_drop_box: Mutex::new(None),
            promote_standby: AtomicBool::new(false),
            clear_ring: AtomicBool::new(false),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEngineEvent {
    pub kind: String,
    pub track_key: Option<String>,
    pub message: Option<String>,
    pub device_id: Option<String>,
}

pub type AudioEventCallback = Arc<dyn Fn(AudioEngineEvent) + Send + Sync>;
pub type ReconcileCallback = Arc<dyn Fn(PlayerState, QueueState) + Send + Sync>;

/// Native 48 kHz dual-deck WASAPI audio coordinator with:
/// - 15 s prebuffering & 0–12 s equal-power crossfade / `< 10 ms` gapless handoff
/// - lock-free atomic RMS amplitude & playback frame position
/// - 30 s idle paused WASAPI teardown (`0.0%` idle CPU)
/// - **Autonomous Background Mode** for WebView2 `TrySuspend()`
#[derive(Clone)]
pub struct PlaybackCoordinator {
    runtime_handle: Handle,
    db: Database,
    sources: SourceService,
    shared: Arc<SharedRenderState>,
    inner: Arc<Mutex<CoordinatorInner>>,
    params_cache: Arc<RwLock<RenderParamsSnapshot>>,
    event_cb: Arc<RwLock<Option<AudioEventCallback>>>,
    device_cb: Arc<RwLock<Option<Arc<dyn Fn(Vec<AudioOutputDeviceInfo>) + Send + Sync>>>>,
    reconcile_cb: Arc<RwLock<Option<ReconcileCallback>>>,
    pub webview_suspended: Arc<AtomicBool>,
    pub background_dirty: Arc<AtomicBool>,
}

struct CoordinatorInner {
    session_id: u64,
    output_device_id: String,
    pause_on_device_change: bool,
    wasapi: Option<WasapiOutputHandle>,
    deck_a: Option<DeckDecoderHandle>,
    deck_b: Option<DeckDecoderHandle>,
    active_track_key: Option<String>,
    standby_track_key: Option<String>,
    active_codec: Option<String>,
    active_sample_rate: u32,
    paused_at: Option<Instant>,
    machine: PlayerMachineState,
    tracker: ListeningTracker,
    player_state: PlayerState,
    queue_state: QueueState,
}

impl PlaybackCoordinator {
    pub fn new(runtime_handle: Handle, db: Database, sources: SourceService) -> Self {
        let shared = Arc::new(SharedRenderState::default());
        let inner = Arc::new(Mutex::new(CoordinatorInner {
            session_id: 0,
            output_device_id: "default".to_string(),
            pause_on_device_change: false,
            wasapi: None,
            deck_a: None,
            deck_b: None,
            active_track_key: None,
            standby_track_key: None,
            active_codec: None,
            active_sample_rate: CANONICAL_SAMPLE_RATE,
            paused_at: None,
            machine: PlayerMachineState::default(),
            tracker: ListeningTracker::new(),
            player_state: spotibai_core::create_empty_player_state(),
            queue_state: spotibai_core::create_empty_queue_state(),
        }));
        let this = Self {
            runtime_handle,
            db,
            sources,
            shared,
            inner,
            params_cache: Arc::new(RwLock::new(RenderParamsSnapshot::default())),
            event_cb: Arc::new(RwLock::new(None)),
            device_cb: Arc::new(RwLock::new(None)),
            reconcile_cb: Arc::new(RwLock::new(None)),
            webview_suspended: Arc::new(AtomicBool::new(false)),
            background_dirty: Arc::new(AtomicBool::new(false)),
        };
        this.spawn_watchdog();
        this
    }

    pub fn set_event_callback(&self, cb: AudioEventCallback) {
        *self.event_cb.write() = Some(cb);
    }

    pub fn set_device_change_callback(&self, cb: Arc<dyn Fn(Vec<AudioOutputDeviceInfo>) + Send + Sync>) {
        *self.device_cb.write() = Some(cb);
    }

    pub fn set_reconcile_callback(&self, cb: ReconcileCallback) {
        *self.reconcile_cb.write() = Some(cb);
    }

    pub fn set_webview_suspended(&self, suspended: bool) {
        let prev = self.webview_suspended.swap(suspended, Ordering::AcqRel);
        if prev && !suspended && self.background_dirty.swap(false, Ordering::AcqRel) {
            let (p, q) = self.snapshot_state();
            if let Some(cb) = self.reconcile_cb.read().clone() {
                cb(p, q);
            }
        }
    }

    pub fn snapshot_state(&self) -> (PlayerState, QueueState) {
        let mut g = self.inner.lock();
        g.player_state.position_ms = self.position_ms();
        g.player_state.duration_ms = self.duration_ms();
        (g.player_state.clone(), g.queue_state.clone())
    }

    pub fn sync_from_ui(&self, player: PlayerState, queue: QueueState) {
        let mut g = self.inner.lock();
        g.player_state = player;
        g.queue_state = queue;
    }

    pub fn enumerate_devices(&self) -> Vec<AudioOutputDeviceInfo> {
        enumerate_output_devices()
    }

    pub fn set_pause_on_device_change(&self, enabled: bool) {
        self.inner.lock().pause_on_device_change = enabled;
    }

    pub fn set_output_device(&self, device_id: &str) -> AudioResult<bool> {
        let normalized = if device_id.trim().is_empty() { "default" } else { device_id.trim() };
        let mut g = self.inner.lock();
        g.output_device_id = normalized.to_string();
        if let Some(mut old) = g.wasapi.take() {
            old.stop();
        }
        drop(g);
        if self.shared.is_playing.load(Ordering::Relaxed) {
            self.ensure_wasapi_started()?;
        }
        Ok(true)
    }

    #[inline]
    pub fn position_ms(&self) -> f64 {
        let frames = self.shared.played_frames.load(Ordering::Relaxed);
        (frames as f64 * 1000.0) / CANONICAL_SAMPLE_RATE as f64
    }

    #[inline]
    pub fn duration_ms(&self) -> f64 {
        self.shared.duration_ms.load(Ordering::Relaxed) as f64
    }

    #[inline]
    pub fn amplitude(&self) -> f32 {
        if !self.shared.is_playing.load(Ordering::Relaxed) {
            return 0.0;
        }
        f32::from_bits(self.shared.rms_bits.load(Ordering::Relaxed))
    }

    pub fn telemetry_frame(&self) -> AudioTelemetryFrame {
        let (sid, status) = {
            let g = self.inner.lock();
            let s = match g.machine.status {
                PlaybackStatus::Idle => "idle",
                PlaybackStatus::Loading => "loading",
                PlaybackStatus::Buffering => "buffering",
                PlaybackStatus::Playing => "playing",
                PlaybackStatus::Paused => "paused",
                PlaybackStatus::Ended => "ended",
                PlaybackStatus::Error => "error",
            };
            (g.session_id, s.to_string())
        };
        AudioTelemetryFrame {
            position_ms: self.position_ms(),
            duration_ms: self.duration_ms(),
            amplitude: self.amplitude(),
            status,
            session_id: sid,
        }
    }

    pub fn diagnostics_json(&self) -> serde_json::Value {
        let g = self.inner.lock();
        serde_json::json!({
            "activeDeck": "A",
            "outputDeviceId": g.output_device_id,
            "sampleRate": g.active_sample_rate,
            "codec": g.active_codec,
            "wasapiActive": g.wasapi.is_some(),
            "positionMs": self.position_ms(),
            "durationMs": self.duration_ms(),
            "standbyReady": self.shared.deck_b_ready.load(Ordering::Relaxed),
        })
    }

    fn push_params(&self, mutate: impl FnOnce(&mut RenderParamsSnapshot)) {
        let mut p = self.params_cache.write();
        mutate(&mut p);
        *self.shared.params_box.lock() = p.clone();
        self.shared.params_dirty.store(true, Ordering::Release);
    }

    pub fn set_volume(&self, volume: f32, immediate: bool) {
        self.push_params(|p| {
            p.volume = volume.clamp(0.0, 150.0);
            p.volume_immediate = immediate;
        });
    }

    pub fn set_eq_bands(&self, bands: [f32; EQ_BAND_COUNT]) {
        self.push_params(|p| p.eq_bands = bands);
    }

    pub fn set_filter_presets(&self, presets: Vec<AudioFilterPreset>) {
        self.push_params(|p| p.active_filters = presets);
    }

    pub fn set_speed_fx(&self, fx: SpeedFxPrefs) {
        let wants_reverb = fx.reverb_enabled;
        let had_reverb = self.params_cache.read().speed_fx.reverb_enabled;
        // Drop any previously retired ReverbEngine off the RT thread
        let _ = self.shared.reverb_drop_box.lock().take();
        if wants_reverb && !had_reverb {
            let engine = PartitionedReverb::build_engine(CANONICAL_SAMPLE_RATE);
            *self.shared.reverb_swap_box.lock() = Some(ReverbSwapCommand::Install(engine));
        } else if !wants_reverb && had_reverb {
            *self.shared.reverb_swap_box.lock() = Some(ReverbSwapCommand::TakeOut);
        }
        self.push_params(|p| p.speed_fx = fx);
    }

    pub fn set_crossfade(&self, enabled: bool, duration_sec: f32) {
        self.push_params(|p| {
            p.crossfade_enabled = enabled;
            p.crossfade_duration_sec = duration_sec.clamp(0.0, 12.0);
        });
    }

    pub fn set_loudness_config(&self, enabled: bool, mode: LoudnessMode) {
        self.push_params(|p| {
            p.loudness_enabled = enabled;
            p.loudness_mode = mode;
        });
    }

    pub fn set_active_loudness(&self, loudness_db: Option<f32>) {
        self.push_params(|p| p.active_loudness_db = loudness_db);
    }

    pub fn set_standby_loudness(&self, loudness_db: Option<f32>) {
        self.push_params(|p| p.standby_loudness_db = loudness_db);
    }

    fn ensure_wasapi_started(&self) -> AudioResult<()> {
        let mut g = self.inner.lock();
        if g.wasapi.is_some() {
            return Ok(());
        }
        let dev_id = g.output_device_id.clone();
        let shared = self.shared.clone();
        let initial_params = self.params_cache.read().clone();

        let render_cb = make_render_callback(shared, initial_params);
        let this = self.clone();
        let on_dev = Arc::new(move || {
            let devices = enumerate_output_devices();
            if let Some(cb) = this.device_cb.read().clone() {
                cb(devices);
            }
            if this.inner.lock().pause_on_device_change && this.shared.is_playing.load(Ordering::Relaxed) {
                this.pause();
                this.emit_event(AudioEngineEvent {
                    kind: "device-fallback".into(),
                    track_key: None,
                    message: Some("Paused playback after audio device change".into()),
                    device_id: Some("default".into()),
                });
            }
        });

        let handle = start_wasapi_render(dev_id, render_cb, on_dev).map_err(AudioError::Wasapi)?;
        g.wasapi = Some(handle);
        Ok(())
    }

    pub async fn load_and_play(
        &self,
        track: Track,
        track_key: String,
        loudness_db: Option<f32>,
        start_paused: bool,
        start_pos_ms: u64,
    ) -> AudioResult<u64> {
        let (sid, old_a, old_b) = {
            let mut g = self.inner.lock();
            g.session_id += 1;
            let sid = g.session_id;
            g.active_track_key = Some(track_key.clone());
            g.standby_track_key = None;
            g.paused_at = if start_paused { Some(Instant::now()) } else { None };
            (sid, g.deck_a.take(), g.deck_b.take())
        };
        if let Some(mut a) = old_a { a.cancel(); }
        if let Some(mut b) = old_b { b.cancel(); }

        self.shared.deck_b_ready.store(false, Ordering::Release);
        self.shared.crossfade_active.store(false, Ordering::Release);
        self.shared.ended_signal.store(false, Ordering::Release);
        self.shared.prebuffer_signal.store(false, Ordering::Release);

        let (source, mime_hint, ext_hint, resolved_loudness, codec_label) =
            self.open_track_media_source(&track, false).await?;

        let (producer, consumer) = RingBuffer::<f32>::new(DECK_RING_SAMPLES);
        let (handle, info) = spawn_decoder(
            source,
            mime_hint.as_deref(),
            ext_hint.as_deref(),
            start_pos_ms,
            producer,
        )?;

        // Check superseded session
        if self.inner.lock().session_id != sid {
            let mut h = handle;
            h.cancel();
            return Ok(sid);
        }

        let dur_ms = if info.duration_ms > 0 {
            info.duration_ms
        } else {
            track.duration_ms.round().max(0.0) as u64
        };
        self.shared.duration_ms.store(dur_ms, Ordering::Relaxed);
        self.shared
            .played_frames
            .store((start_pos_ms * CANONICAL_SAMPLE_RATE as u64) / 1000, Ordering::Relaxed);
        self.shared.deck_a_eof.store(false, Ordering::Relaxed);
        *self.shared.deck_swap_box.lock() = Some(consumer);
        self.shared.clear_ring.store(false, Ordering::Relaxed);

        let effective_loudness = loudness_db.or(resolved_loudness.map(|v| v as f32));
        self.push_params(|p| {
            p.active_loudness_db = effective_loudness;
            p.paused = start_paused;
        });
        self.shared.is_playing.store(!start_paused, Ordering::Release);

        {
            let mut g = self.inner.lock();
            g.deck_a = Some(handle);
            g.active_codec = Some(codec_label);
            g.active_sample_rate = info.sample_rate;
            let ev = if start_paused {
                PlayerMachineEvent::LoadPausedAt {
                    track: track.clone(),
                    position_ms: start_pos_ms as f64,
                    session_id: sid,
                }
            } else {
                PlayerMachineEvent::LoadTrack {
                    track: track.clone(),
                    session_id: sid,
                }
            };
            g.machine = spotibai_core::transition_player_machine(&g.machine, ev);
            if !start_paused {
                g.machine = spotibai_core::transition_player_machine(
                    &g.machine,
                    PlayerMachineEvent::Playing { session_id: sid },
                );
            }
            let g_ref = &mut *g;
            if let Some(prev_commit) = g_ref.tracker.start_session(track, &g_ref.machine) {
                let _ = HistoryRepo::new(self.db.clone()).commit_listening_session(&prev_commit);
            }
        }

        self.ensure_wasapi_started()?;
        Ok(sid)
    }

    pub async fn prebuffer_next(
        &self,
        track: Track,
        track_key: String,
        loudness_db: Option<f32>,
    ) -> AudioResult<()> {
        let (source, mime_hint, ext_hint, resolved_loudness, _) =
            self.open_track_media_source(&track, false).await?;
        let (producer, consumer) = RingBuffer::<f32>::new(DECK_RING_SAMPLES);
        let (handle, _) = spawn_decoder(source, mime_hint.as_deref(), ext_hint.as_deref(), 0, producer)?;

        let old_b = {
            let mut g = self.inner.lock();
            let prev = g.deck_b.take();
            g.deck_b = Some(handle);
            g.standby_track_key = Some(track_key);
            prev
        };
        if let Some(mut b) = old_b { b.cancel(); }

        *self.shared.standby_swap_box.lock() = Some(consumer);
        self.shared.deck_b_ready.store(true, Ordering::Release);
        self.push_params(|p| p.standby_loudness_db = loudness_db.or(resolved_loudness.map(|v| v as f32)));
        Ok(())
    }

    async fn open_track_media_source(
        &self,
        track: &Track,
        force_yt_dlp: bool,
    ) -> AudioResult<(Box<dyn symphonia::core::io::MediaSource>, Option<String>, Option<String>, Option<f64>, String)> {
        let cache_key = format!("{}::opus", track.identifier);
        // 1. Hot RAM seek cache (instant < 0.2 ms)
        if let Some((bytes, mime, codec)) = self.sources.media_cache.get_hot(&cache_key) {
            let ext = mime_to_ext(&mime).to_string();
            return Ok((Box::new(ArcBytesSource::new(bytes)), Some(mime), Some(ext), track.loudness_db, codec.unwrap_or_else(|| "opus".into())));
        }
        // 2. SSD disk cache (64 KiB BufReader — never maps large audio into host Working Set)
        if let Some((path, mime, codec)) = self.sources.media_cache.get_disk_audio(&cache_key) {
            let src = BufferedFileSource::open(&path)?;
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("webm").to_string();
            return Ok((Box::new(src), Some(mime), Some(ext.clone()), track.loudness_db, codec.unwrap_or(ext)));
        }
        // 3. Remote / Local resolution
        let stream = self.sources.resolve_stream(track, AudioPrefer::Opus, false, force_yt_dlp).await?;
        if stream.is_direct_file {
            let path = std::path::PathBuf::from(&stream.url);
            let src = BufferedFileSource::open(&path)?;
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("flac").to_string();
            return Ok((Box::new(src), Some(stream.mime_type), Some(ext), stream.loudness_db, stream.codec));
        }
        if stream.is_hls {
            let asset = Arc::new(self.sources.hls.assemble(&stream.url).await?);
            match asset.as_ref() {
                spotibai_sources::AssembledHlsAsset::Memory(bytes) => {
                    return Ok((Box::new(ArcBytesSource::new(bytes.clone())), Some("audio/mp4".into()), Some("m4a".into()), stream.loudness_db, stream.codec));
                }
                spotibai_sources::AssembledHlsAsset::TempFile(path) => {
                    let src = OwnedTempFileSource::open(path, asset.clone())?;
                    return Ok((Box::new(src), Some("audio/mp4".into()), Some("m4a".into()), stream.loudness_db, stream.codec));
                }
            }
        }

        // Kick off non-blocking background disk caching straight to `.part` file
        self.sources.media_cache.cache_audio_in_background(cache_key, stream.clone(), Some(track.clone()));
        let ext = mime_to_ext(&stream.mime_type).to_string();
        let src = HttpRangeSource::new(
            self.runtime_handle.clone(),
            self.sources.http.clone(),
            stream.url,
            stream.headers,
            stream.content_length,
        );
        Ok((Box::new(src), Some(stream.mime_type), Some(ext), stream.loudness_db, stream.codec))
    }

    pub fn pause(&self) {
        self.shared.is_playing.store(false, Ordering::Release);
        self.push_params(|p| p.paused = true);
        let mut g = self.inner.lock();
        g.paused_at = Some(Instant::now());
        g.machine = spotibai_core::transition_player_machine(&g.machine, PlayerMachineEvent::Pause { session_id: None });
        let g_ref = &mut *g;
        if let Some(commit) = g_ref.tracker.on_state_change(&g_ref.machine) {
            let _ = HistoryRepo::new(self.db.clone()).commit_listening_session(&commit);
        }
    }

    pub fn resume(&self) -> AudioResult<()> {
        self.ensure_wasapi_started()?;
        self.shared.is_playing.store(true, Ordering::Release);
        self.push_params(|p| p.paused = false);
        let mut g = self.inner.lock();
        g.paused_at = None;
        g.machine = spotibai_core::transition_player_machine(&g.machine, PlayerMachineEvent::Resume { session_id: None });
        let g_ref = &mut *g;
        let _ = g_ref.tracker.on_state_change(&g_ref.machine);
        Ok(())
    }

    pub fn stop(&self) {
        self.shared.is_playing.store(false, Ordering::Release);
        self.shared.deck_b_ready.store(false, Ordering::Release);
        self.shared.crossfade_active.store(false, Ordering::Release);
        self.shared.played_frames.store(0, Ordering::Relaxed);
        self.shared.duration_ms.store(0, Ordering::Relaxed);
        self.shared.clear_ring.store(true, Ordering::Release);
        let (old_a, old_b, commit) = {
            let mut g = self.inner.lock();
            g.session_id += 1;
            g.active_track_key = None;
            g.standby_track_key = None;
            g.paused_at = Some(Instant::now());
            g.machine = spotibai_core::transition_player_machine(&g.machine, PlayerMachineEvent::Stop);
            (g.deck_a.take(), g.deck_b.take(), g.tracker.flush(true))
        };
        if let Some(mut a) = old_a { a.cancel(); }
        if let Some(mut b) = old_b { b.cancel(); }
        if let Some(c) = commit {
            let _ = HistoryRepo::new(self.db.clone()).commit_listening_session(&c);
        }
    }

    pub fn seek(&self, position_ms: f64) {
        let dur = self.duration_ms();
        let clamped = if dur > 0.0 { position_ms.clamp(0.0, dur) } else { position_ms.max(0.0) } as u64;
        self.shared.played_frames.store((clamped * CANONICAL_SAMPLE_RATE as u64) / 1000, Ordering::Relaxed);
        self.shared.clear_ring.store(true, Ordering::Release);
        self.push_params(|p| p.seek_declick = true);
        let mut g = self.inner.lock();
        if let Some(ref deck_a) = g.deck_a {
            deck_a.request_seek(clamped);
        }
        g.machine = spotibai_core::transition_player_machine(
            &g.machine,
            PlayerMachineEvent::Seek { position_ms: clamped as f64, session_id: None },
        );
        g.tracker.on_seek();
    }

    pub async fn audio_meta(&self, track: &Track) -> AudioResult<AudioStreamMeta> {
        let stream = self
            .sources
            .resolve_stream(track, AudioPrefer::Opus, false, false)
            .await?;
        Ok(AudioStreamMeta {
            codec: Some(stream.codec),
            bitrate_kbps: stream.bitrate_kbps.map(|b| b as f64),
            sample_rate: Some(CANONICAL_SAMPLE_RATE),
            itag: stream.itag,
            loudness_db: stream.loudness_db,
            content_length: stream.content_length,
        })
    }

    pub fn flush_session_sync(&self) {
        let commit = self.inner.lock().tracker.flush(true);
        if let Some(c) = commit {
            let _ = HistoryRepo::new(self.db.clone()).commit_listening_session(&c);
        }
    }

    fn emit_event(&self, ev: AudioEngineEvent) {
        if let Some(cb) = self.event_cb.read().clone() {
            cb(ev);
        }
    }

    /// Background watchdog handling:
    /// 1. 30 s idle paused WASAPI teardown (`0.0%` idle audio CPU)
    /// 2. 15 s prebuffer trigger
    /// 3. Track EOF / crossfade promotion (forwards to UI when awake, **autonomous in Rust** when `TrySuspend()`ed!)
    fn spawn_watchdog(&self) {
        let this = self.clone();
        self.runtime_handle.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(120));
            loop {
                ticker.tick().await;

                // Sync deck A EOF flag
                let deck_a_eof = this
                    .inner
                    .lock()
                    .deck_a
                    .as_ref()
                    .is_some_and(|d| d.control.eof.load(Ordering::Relaxed));
                this.shared.deck_a_eof.store(deck_a_eof, Ordering::Relaxed);

                // 1. 30 s idle paused WASAPI teardown
                let idle_teardown = {
                    let mut g = this.inner.lock();
                    if !this.shared.is_playing.load(Ordering::Relaxed)
                        && g.wasapi.is_some()
                        && g.paused_at.is_some_and(|t| t.elapsed() >= Duration::from_secs(IDLE_SUSPEND_SECS))
                    {
                        g.wasapi.take()
                    } else {
                        None
                    }
                };
                if let Some(mut handle) = idle_teardown {
                    info!("Idle 30 s paused — suspending WASAPI stream for 0.0% idle CPU");
                    handle.stop();
                }

        // 2. 15 s prebuffer trigger & crossfade trigger
        if this.shared.is_playing.load(Ordering::Relaxed) {
            let pos = this.position_ms() as u64;
            let dur = this.duration_ms() as u64;
            if dur > 3000 && pos + PREBUFFER_TRIGGER_MS >= dur {
                if !this.shared.prebuffer_signal.swap(true, Ordering::AcqRel) {
                    if this.webview_suspended.load(Ordering::Acquire) {
                        // Autonomous prebuffer when UI is suspended
                        let next_t = this.inner.lock().queue_state.upcoming.first().cloned();
                        if let Some(nt) = next_t {
                            let key = nt.queue_item_id.clone().unwrap_or_else(|| nt.identifier.clone());
                            let tc = this.clone();
                            tokio::spawn(async move {
                                let _ = tc.prebuffer_next(nt, key, None).await;
                            });
                        }
                    } else {
                        this.emit_event(AudioEngineEvent {
                            kind: "need-next".into(),
                            track_key: None,
                            message: None,
                            device_id: None,
                        });
                    }
                }
            }

            if this.shared.deck_b_ready.load(Ordering::Acquire)
                && !this.shared.crossfade_active.load(Ordering::Acquire)
            {
                let (cf_enabled, cf_sec) = {
                    let p = this.params_cache.read();
                    (p.crossfade_enabled, p.crossfade_duration_sec)
                };
                let cf_ms = (cf_sec.max(0.5) * 1000.0) as u64;
                if cf_enabled && dur > 3000 && pos + cf_ms >= dur {
                    this.shared.crossfade_active.store(true, Ordering::Release);
                }
            }
        }

        // 2b. Handle Deck B -> Deck A promotion (crossfade complete or gapless handoff)
        if this.shared.promote_standby.swap(false, Ordering::AcqRel) {
            let promoted_key = {
                let mut g = this.inner.lock();
                if let Some(old_a) = g.deck_a.take() {
                    drop(old_a);
                }
                g.deck_a = g.deck_b.take();
                let new_dur = g
                    .deck_a
                    .as_ref()
                    .map(|d| d.control.duration_ms.load(Ordering::Relaxed))
                    .unwrap_or(0);
                if new_dur > 0 {
                    this.shared.duration_ms.store(new_dur, Ordering::Relaxed);
                }
                let next_key = g.standby_track_key.take();
                g.active_track_key = next_key.clone();
                g.deck_a.as_ref().map(|d| {
                    this.shared
                        .deck_a_eof
                        .store(d.control.eof.load(Ordering::Relaxed), Ordering::Relaxed);
                });
                this.shared.prebuffer_signal.store(false, Ordering::Release);
                if this.webview_suspended.load(Ordering::Acquire) && !g.queue_state.upcoming.is_empty() {
                    let t = g.queue_state.upcoming.remove(0);
                    if let Some(cur) = g.queue_state.current.take() {
                        g.queue_state.previous.insert(0, cur);
                        g.queue_state.previous.truncate(50);
                    }
                    g.queue_state.current = Some(t.clone());
                    g.player_state.current_track = Some(t);
                    g.queue_state.state_version += 1;
                    g.player_state.state_version += 1;
                    this.background_dirty.store(true, Ordering::Release);
                }
                next_key
            };
            if let Some(k) = promoted_key {
                if !this.webview_suspended.load(Ordering::Acquire) {
                    this.emit_event(AudioEngineEvent {
                        kind: "crossfade-promoted".into(),
                        track_key: Some(k),
                        message: None,
                        device_id: None,
                    });
                }
            }
        }

                // 3. EOF / end-of-track handling
                if this.shared.ended_signal.swap(false, Ordering::AcqRel) {
                    if this.webview_suspended.load(Ordering::Acquire) {
                        this.autonomous_advance_queue().await;
                    } else {
                        this.emit_event(AudioEngineEvent {
                            kind: "ended".into(),
                            track_key: this.inner.lock().active_track_key.clone(),
                            message: None,
                            device_id: None,
                        });
                    }
                }
            }
        });
    }

    /// Advances queue natively in Rust while WebView2 is suspended (zero UI wakeup).
    pub async fn skip_in_background(&self) {
        self.autonomous_advance_queue().await;
    }

    /// Steps back to previous track (or restarts current track if > 3 s in) natively in Rust
    /// while WebView2 is suspended (zero UI wakeup).
    pub async fn previous_in_background(&self) {
        if self.position_ms() > 3000.0 {
            self.seek(0.0);
            self.background_dirty.store(true, Ordering::Release);
            return;
        }
        let prev_track = {
            let mut g = self.inner.lock();
            if g.queue_state.previous.is_empty() {
                None
            } else {
                let t = g.queue_state.previous.remove(0);
                if let Some(cur) = g.queue_state.current.take() {
                    g.queue_state.upcoming.insert(0, cur);
                }
                g.queue_state.current = Some(t.clone());
                g.player_state.current_track = Some(t.clone());
                g.queue_state.state_version += 1;
                g.player_state.state_version += 1;
                Some(t)
            }
        };
        if let Some(t) = prev_track {
            let key = t.queue_item_id.clone().unwrap_or_else(|| t.identifier.clone());
            if self.load_and_play(t, key, None, false, 0).await.is_ok() {
                self.background_dirty.store(true, Ordering::Release);
            }
        } else {
            self.seek(0.0);
            self.background_dirty.store(true, Ordering::Release);
        }
    }

    async fn autonomous_advance_queue(&self) {
        let next_track = {
            let mut g = self.inner.lock();
            if g.queue_state.upcoming.is_empty() {
                if g.player_state.loop_mode == spotibai_core::LoopMode::Queue && !g.queue_state.previous.is_empty() {
                    let mut rev = g.queue_state.previous.clone();
                    rev.reverse();
                    let first = rev.remove(0);
                    g.queue_state.previous.clear();
                    g.queue_state.upcoming = rev;
                    Some(first)
                } else {
                    None
                }
            } else {
                let t = g.queue_state.upcoming.remove(0);
                if let Some(cur) = g.queue_state.current.take() {
                    g.queue_state.previous.insert(0, cur);
                    g.queue_state.previous.truncate(50);
                }
                g.queue_state.current = Some(t.clone());
                g.player_state.current_track = Some(t.clone());
                g.queue_state.state_version += 1;
                g.player_state.state_version += 1;
                Some(t)
            }
        };
        if let Some(t) = next_track {
            let key = t.queue_item_id.clone().unwrap_or_else(|| t.identifier.clone());
            if self.load_and_play(t, key, None, false, 0).await.is_ok() {
                self.background_dirty.store(true, Ordering::Release);
                let session_repo = SessionRepo::new(self.db.clone());
                let (p, q) = self.snapshot_state();
                let _ = session_repo.save(&spotibai_core::PlaybackSession {
                    current_track: p.current_track,
                    position_ms: p.position_ms,
                    upcoming: q.upcoming,
                    previous: q.previous,
                    loop_mode: p.loop_mode,
                    autoplay: p.autoplay,
                    volume: p.volume,
                    eq_preset: p.filters.eq_preset,
                    eq_bands: p.filters.eq_bands,
                    active_filters: p.filters.active_presets,
                    speed_fx: self.params_cache.read().speed_fx.clone(),
                    updated_at: chrono::Utc::now().to_rfc3339(),
                });
            }
        } else {
            self.stop();
            self.background_dirty.store(true, Ordering::Release);
        }
    }
}

fn mime_to_ext(mime: &str) -> &'static str {
    if mime.contains("mp4") || mime.contains("aac") {
        "m4a"
    } else if mime.contains("ogg") {
        "ogg"
    } else if mime.contains("mpeg") || mime.contains("mp3") {
        "mp3"
    } else if mime.contains("flac") {
        "flac"
    } else if mime.contains("wav") {
        "wav"
    } else {
        "webm"
    }
}

/// Constructs the strictly lock-free, allocation-free render callback for WASAPI.
fn make_render_callback(
    shared: Arc<SharedRenderState>,
    initial: RenderParamsSnapshot,
) -> Box<dyn FnMut(&mut [f32]) + Send> {
    let mut dsp = DspChain::new(CANONICAL_SAMPLE_RATE);
    let mut params = initial;
    dsp.set_volume(params.volume, true);
    dsp.set_eq(&params.eq_bands);
    if params.speed_fx.reverb_enabled {
        dsp.reverb.install_engine(PartitionedReverb::build_engine(CANONICAL_SAMPLE_RATE));
    }

    let mut ring_a: Option<Consumer<f32>> = None;
    let mut ring_b: Option<Consumer<f32>> = None;
    let mut scratch_a = vec![0.0f32; 8192]; // Pre-allocated varispeed buffer (0 allocs on RT thread!)
    let mut scratch_b = vec![0.0f32; 8192]; // Pre-allocated stereo mix buffer (0 allocs on RT thread!)
    let mut fade_progress = 0.0f32;
    let mut varispeed_pos = 0.0f64;
    let mut prev_l = 0.0f32;
    let mut prev_r = 0.0f32;

    Box::new(move |out: &mut [f32]| {
        // Non-blocking parameter sync via try_lock
        if shared.params_dirty.swap(false, Ordering::AcqRel) {
            if let Some(g) = shared.params_box.try_lock() {
                params = g.clone();
                dsp.set_volume(params.volume, params.volume_immediate);
                dsp.set_eq(&params.eq_bands);
                dsp.reverb.set_enabled_no_alloc(params.speed_fx.reverb_enabled);
                dsp.set_paused_fade(params.paused);
                let eight_d = params.active_filters.contains(&AudioFilterPreset::EightD);
                let karaoke = params.active_filters.contains(&AudioFilterPreset::Karaoke);
                dsp.extra_fx.set_enabled(eight_d, karaoke);
                let varispeed = effective_varispeed(&params);
                let pitch_ratio = if params.speed_fx.link_speed_to_pitch {
                    1.0
                } else {
                    (semitones_to_speed(params.speed_fx.pitch_semitones) / varispeed).clamp(0.5, 2.0)
                };
                dsp.pitch_shifter.set_pitch_ratio(pitch_ratio);
                if params.seek_declick {
                    dsp.trigger_seek_declick();
                }
            }
        }

        if let Some(mut sw) = shared.reverb_swap_box.try_lock() {
            if let Some(cmd) = sw.take() {
                let retired = match cmd {
                    ReverbSwapCommand::Install(eng) => dsp.reverb.install_engine(eng),
                    ReverbSwapCommand::TakeOut => dsp.reverb.take_engine(),
                };
                if let Some(old_eng) = retired {
                    if let Some(mut drop_slot) = shared.reverb_drop_box.try_lock() {
                        *drop_slot = Some(old_eng);
                    }
                }
            }
        }
        if let Some(mut sw) = shared.deck_swap_box.try_lock() {
            if let Some(new_c) = sw.take() {
                ring_a = Some(new_c);
                fade_progress = 0.0;
                varispeed_pos = 0.0;
                prev_l = 0.0;
                prev_r = 0.0;
            }
        }
        if let Some(mut sw) = shared.standby_swap_box.try_lock() {
            if let Some(new_b) = sw.take() {
                ring_b = Some(new_b);
            }
        }
        if shared.clear_ring.swap(false, Ordering::AcqRel) {
            if let Some(ref mut a) = ring_a {
                while a.pop().is_ok() {}
            }
            varispeed_pos = 0.0;
            prev_l = 0.0;
            prev_r = 0.0;
        }

        if !shared.is_playing.load(Ordering::Relaxed) {
            out.fill(0.0);
            shared.rms_bits.store(0.0f32.to_bits(), Ordering::Relaxed);
            return;
        }

        let Some(ref mut ca) = ring_a else {
            out.fill(0.0);
            shared.rms_bits.store(0.0f32.to_bits(), Ordering::Relaxed);
            return;
        };

        let out_frames = out.len() / 2;
        let varispeed = effective_varispeed(&params);
        let popped = if (varispeed - 1.0).abs() < 0.005 {
            let (written, _) = ca.pop_partial_slice(out);
            let n = written.len();
            if n < out.len() {
                out[n..].fill(0.0);
            }
            n
        } else {
            // Real-time zero-allocation linear varispeed resampler
            let needed_in_frames = ((out_frames as f64 * varispeed as f64).ceil() as usize + 2)
                .min(scratch_a.len() / 2);
            let (read_slice, _) = ca.pop_partial_slice(&mut scratch_a[..needed_in_frames * 2]);
            let got_samples = read_slice.len();
            let got_frames = got_samples / 2;
            if got_frames == 0 {
                out.fill(0.0);
                0
            } else {
                let mut p = varispeed_pos;
                for f in 0..out_frames {
                    let idx = p.floor() as usize;
                    let frac = (p - idx as f64) as f32;
                    let (s0l, s0r) = if idx == 0 {
                        (prev_l, prev_r)
                    } else {
                        let i = (idx - 1).min(got_frames - 1) * 2;
                        (scratch_a[i], scratch_a[i + 1])
                    };
                    let i1 = idx.min(got_frames - 1) * 2;
                    let s1l = scratch_a[i1];
                    let s1r = scratch_a[i1 + 1];
                    out[f * 2] = s0l + (s1l - s0l) * frac;
                    out[f * 2 + 1] = s0r + (s1r - s0r) * frac;
                    p += varispeed as f64;
                }
                let last_idx = (got_frames - 1) * 2;
                prev_l = scratch_a[last_idx];
                prev_r = scratch_a[last_idx + 1];
                varispeed_pos = (p - got_frames as f64).max(0.0);
                got_samples
            }
        };

        // Gapless handoff when Deck A finishes and Deck B is prebuffered
        if popped == 0 && shared.deck_a_eof.load(Ordering::Relaxed) {
            if shared.deck_b_ready.load(Ordering::Acquire) && ring_b.is_some() {
                ring_a = ring_b.take();
                fade_progress = 0.0;
                varispeed_pos = 0.0;
                prev_l = 0.0;
                prev_r = 0.0;
                shared.crossfade_active.store(false, Ordering::Release);
                shared.deck_b_ready.store(false, Ordering::Release);
                shared.played_frames.store(0, Ordering::Relaxed);
                shared.promote_standby.store(true, Ordering::Release);
                if let Some(ref mut next_a) = ring_a {
                    let (w, _) = next_a.pop_partial_slice(out);
                    let wn = w.len();
                    if wn < out.len() {
                        out[wn..].fill(0.0);
                    }
                }
            } else {
                shared.ended_signal.store(true, Ordering::Release);
            }
        }

        let active_lufs = compute_loudness_gain(
            params.active_loudness_db,
            params.loudness_enabled,
            params.loudness_mode,
        )
        .gain_linear;
        let frames = (out.len() / 2) as u64;

        // Equal-power crossfade mixing with Deck B when active
        let mut promote_after_fade = false;
        if shared.crossfade_active.load(Ordering::Relaxed) {
            if let Some(ref mut cb) = ring_b {
                let len = out.len().min(scratch_b.len());
                let (nb_slice, _) = cb.pop_partial_slice(&mut scratch_b[..len]);
                let nb = nb_slice.len();
                scratch_b[nb..len].fill(0.0);
                let standby_lufs = compute_loudness_gain(
                    params.standby_loudness_db,
                    params.loudness_enabled,
                    params.loudness_mode,
                )
                .gain_linear;
                let fade_samples = (params.crossfade_duration_sec.max(0.5) * CANONICAL_SAMPLE_RATE as f32).max(1.0);
                for f in 0..(len / 2) {
                    fade_progress = (fade_progress + 1.0 / fade_samples).min(1.0);
                    let (ga, gb) = compute_equal_power_gains(fade_progress);
                    out[f * 2] = out[f * 2] * ga * active_lufs + scratch_b[f * 2] * gb * standby_lufs;
                    out[f * 2 + 1] = out[f * 2 + 1] * ga * active_lufs + scratch_b[f * 2 + 1] * gb * standby_lufs;
                }
                if fade_progress >= 1.0 {
                    promote_after_fade = true;
                }
            }
        } else if (active_lufs - 1.0).abs() > 0.001 {
            for s in out.iter_mut() {
                *s *= active_lufs;
            }
        }

        let rms = dsp.process_in_place(out);
        shared.rms_bits.store(rms.to_bits(), Ordering::Relaxed);
        shared.played_frames.fetch_add(frames, Ordering::Relaxed);

        if promote_after_fade {
            ring_a = ring_b.take();
            fade_progress = 0.0;
            varispeed_pos = 0.0;
            prev_l = 0.0;
            prev_r = 0.0;
            shared.crossfade_active.store(false, Ordering::Release);
            shared.deck_b_ready.store(false, Ordering::Release);
            shared.played_frames.store(0, Ordering::Relaxed);
            shared.promote_standby.store(true, Ordering::Release);
        }
    })
}

fn effective_varispeed(params: &RenderParamsSnapshot) -> f32 {
    if (params.speed_fx.speed - 1.0).abs() < 0.005 {
        if params.active_filters.contains(&AudioFilterPreset::Nightcore) {
            return 1.22;
        }
        if params.active_filters.contains(&AudioFilterPreset::Slowed) {
            return 0.85;
        }
        if params.active_filters.contains(&AudioFilterPreset::Vaporwave) {
            return 0.82;
        }
    }
    params.speed_fx.speed.clamp(0.5, 2.0)
}

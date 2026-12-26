use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;
use rtrb::Producer;
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::common::Tier;
use symphonia::core::errors::Error as SymphError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::Time;
use symphonia_opus::OpusDecoder;
use tracing::warn;
use crate::dsp::CANONICAL_SAMPLE_RATE;
use crate::error::{AudioError, AudioResult};

/// 16,384 stereo frames = 32,768 `f32` samples = **128 KB per deck** (~341 ms @ 48 kHz).
pub const DECK_RING_SAMPLES: usize = 16_384 * 2;

pub struct DecodeControl {
    pub cancel: Arc<AtomicBool>,
    pub seek_request_ms: AtomicU64, // u64::MAX = none
    pub duration_ms: AtomicU64,
    pub decoded_frames: AtomicU64,
    pub eof: AtomicBool,
    pub failed: AtomicBool,
}

impl DecodeControl {
    pub fn new_with_cancel(cancel: Arc<AtomicBool>) -> Self {
        Self {
            cancel,
            seek_request_ms: AtomicU64::new(u64::MAX),
            duration_ms: AtomicU64::new(0),
            decoded_frames: AtomicU64::new(0),
            eof: AtomicBool::new(false),
            failed: AtomicBool::new(false),
        }
    }
}

impl Default for DecodeControl {
    fn default() -> Self {
        Self::new_with_cancel(Arc::new(AtomicBool::new(false)))
    }
}

pub struct DecodedStreamInfo {
    pub duration_ms: u64,
    pub sample_rate: u32,
    pub channels: usize,
    pub codec: String,
}

pub struct DeckDecoderHandle {
    pub control: Arc<DecodeControl>,
    join: Option<JoinHandle<()>>,
}

impl DeckDecoderHandle {
    pub fn request_seek(&self, position_ms: u64) {
        self.control.seek_request_ms.store(position_ms, Ordering::Release);
    }

    pub fn cancel(&mut self) {
        self.control.cancel.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }

    /// Cancels the decoder and joins its OS thread off the Tokio async worker pool.
    pub async fn cancel_async(&mut self) {
        self.control.cancel.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = j.join();
            })
            .await;
        }
    }
}

impl Drop for DeckDecoderHandle {
    fn drop(&mut self) {
        self.control.cancel.store(true, Ordering::Release);
    }
}

pub fn build_codec_registry() -> CodecRegistry {
    let mut codecs = CodecRegistry::new();
    symphonia::default::register_enabled_codecs(&mut codecs);
    codecs.register_audio_decoder_at_tier::<OpusDecoder>(Tier::Fallback);
    codecs
}

fn spawn_decode_thread_inner(
    source: Box<dyn MediaSource>,
    mime_hint: Option<String>,
    ext_hint: Option<String>,
    start_position_ms: u64,
    mut producer: Producer<f32>,
    control: Arc<DecodeControl>,
    on_ready: Box<dyn FnOnce(AudioResult<DecodedStreamInfo>) + Send>,
) -> AudioResult<JoinHandle<()>> {
    let ctrl_clone = control;
    thread::Builder::new()
        .name("spotibai-decode".into())
        .spawn(move || {
            let mut hint = Hint::new();
            if let Some(ref ext) = ext_hint {
                hint.with_extension(ext.trim_start_matches('.'));
            }
            if let Some(ref mime) = mime_hint {
                hint.mime_type(mime);
            }

            let mss = MediaSourceStream::new(source, Default::default());
            let fmt_opts = FormatOptions::default();
            let mut format = match symphonia::default::get_probe()
                .probe(&hint, mss, fmt_opts, MetadataOptions::default())
            {
                Ok(f) => f,
                Err(e) => {
                    on_ready(Err(AudioError::Decode(format!("probe failed: {e}"))));
                    return;
                }
            };

            let track = match format.default_track(TrackType::Audio) {
                Some(t) => t,
                None => {
                    on_ready(Err(AudioError::NoAudioTrack));
                    return;
                }
            };
            let track_id = track.id;
            let track_num_frames = track.num_frames;
            let track_duration = track.duration;
            let track_time_base = track.time_base;
            let codec_params = match track
                .codec_params
                .as_ref()
                .and_then(|p| p.audio())
                .cloned()
            {
                Some(p) => p,
                None => {
                    on_ready(Err(AudioError::NoAudioTrack));
                    return;
                }
            };

            let sample_rate = codec_params.sample_rate.unwrap_or(CANONICAL_SAMPLE_RATE);
            let channels = codec_params.channels.as_ref().map(|c| c.count()).unwrap_or(2).max(1);
            let duration_ms = match (track_duration, track_time_base, track_num_frames) {
                (Some(d), Some(tb), _) => tb
                    .calc_duration(d)
                    .map(|t| t.as_millis().max(0) as u64)
                    .unwrap_or(0),
                (_, _, Some(frames)) => frames.saturating_mul(1000) / sample_rate.max(1) as u64,
                _ => 0,
            };

            let codecs = build_codec_registry();
            let mut decoder = match codecs
                .make_audio_decoder(&codec_params, &AudioDecoderOptions::default())
            {
                Ok(d) => d,
                Err(e) => {
                    on_ready(Err(AudioError::Decode(format!("decoder init failed: {e}"))));
                    return;
                }
            };
            let codec_name = decoder.codec_info().short_name.to_string();

            if start_position_ms > 0 {
                let time = Time::try_from_nanos_u128((start_position_ms as u128).saturating_mul(1_000_000))
                    .unwrap_or_else(Time::default);
                let _ = format.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(track_id) });
                decoder.reset();
            }

            if ctrl_clone.cancel.load(Ordering::Acquire) {
                on_ready(Err(AudioError::Decode("decoder cancelled".into())));
                return;
            }

            ctrl_clone.duration_ms.store(duration_ms, Ordering::Relaxed);
            ctrl_clone
                .decoded_frames
                .store((start_position_ms * CANONICAL_SAMPLE_RATE as u64) / 1000, Ordering::Relaxed);

            on_ready(Ok(DecodedStreamInfo {
                duration_ms,
                sample_rate,
                channels,
                codec: codec_name,
            }));

            let mut resampler_pos = 0.0f64;
            let mut prev_l = 0.0f32;
            let mut prev_r = 0.0f32;
            let mut scratch_interleaved: Vec<f32> = Vec::with_capacity(4096);
            let mut stereo_out: Vec<f32> = Vec::with_capacity(8192);
            let ratio = sample_rate as f64 / CANONICAL_SAMPLE_RATE as f64;

            loop {
                if ctrl_clone.cancel.load(Ordering::Acquire) {
                    break;
                }

                // Handle seek request immediately
                let seek_req = ctrl_clone.seek_request_ms.swap(u64::MAX, Ordering::AcqRel);
                if seek_req != u64::MAX {
                    let time = Time::try_from_nanos_u128((seek_req as u128).saturating_mul(1_000_000))
                        .unwrap_or_else(Time::default);
                    if format
                        .seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(track_id) })
                        .is_ok()
                    {
                        decoder.reset();
                        resampler_pos = 0.0;
                        prev_l = 0.0;
                        prev_r = 0.0;
                        ctrl_clone
                            .decoded_frames
                            .store((seek_req * CANONICAL_SAMPLE_RATE as u64) / 1000, Ordering::Relaxed);
                        ctrl_clone.eof.store(false, Ordering::Relaxed);
                    }
                }

                let packet = match format.next_packet() {
                    Ok(Some(p)) => p,
                    Ok(None) => {
                        ctrl_clone.eof.store(true, Ordering::Release);
                        break;
                    }
                    Err(SymphError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                        ctrl_clone.eof.store(true, Ordering::Release);
                        break;
                    }
                    Err(SymphError::ResetRequired) => {
                        decoder.reset();
                        continue;
                    }
                    Err(e) => {
                        warn!("Demux error: {e}");
                        ctrl_clone.failed.store(true, Ordering::Release);
                        ctrl_clone.eof.store(true, Ordering::Release);
                        break;
                    }
                };

                if packet.track_id != track_id {
                    continue;
                }

                let decoded = match decoder.decode(&packet) {
                    Ok(buf) => buf,
                    Err(SymphError::DecodeError(_)) => continue,
                    Err(e) => {
                        warn!("Decode fatal error: {e}");
                        ctrl_clone.failed.store(true, Ordering::Release);
                        break;
                    }
                };

                let frames = decoded.frames();
                if frames == 0 {
                    continue;
                }
                let ch = decoded.spec().channels().count().max(1);
                scratch_interleaved.resize(frames * ch, 0.0);
                decoded.copy_to_slice_interleaved::<f32, _>(&mut scratch_interleaved);

                stereo_out.clear();
                if sample_rate == CANONICAL_SAMPLE_RATE {
                    if ch == 2 {
                        stereo_out.extend_from_slice(&scratch_interleaved);
                    } else if ch == 1 {
                        for &s in &scratch_interleaved {
                            stereo_out.push(s);
                            stereo_out.push(s);
                        }
                    } else {
                        for f in 0..frames {
                            stereo_out.push(scratch_interleaved[f * ch]);
                            stereo_out.push(scratch_interleaved[f * ch + 1]);
                        }
                    }
                } else {
                    // Continuous linear resampler to canonical 48 kHz stereo
                    let mut p = resampler_pos;
                    while p < frames as f64 {
                        let idx = p.floor() as usize;
                        let frac = (p - idx as f64) as f32;
                        let (s0l, s0r) = if idx == 0 {
                            (prev_l, prev_r)
                        } else {
                            let base = (idx - 1) * ch;
                            let l = scratch_interleaved[base];
                            let r = if ch >= 2 { scratch_interleaved[base + 1] } else { l };
                            (l, r)
                        };
                        let base1 = idx * ch;
                        let s1l = scratch_interleaved[base1];
                        let s1r = if ch >= 2 { scratch_interleaved[base1 + 1] } else { s1l };
                        stereo_out.push(s0l + (s1l - s0l) * frac);
                        stereo_out.push(s0r + (s1r - s0r) * frac);
                        p += ratio;
                    }
                    resampler_pos = p - frames as f64;
                    let last_base = (frames - 1) * ch;
                    prev_l = scratch_interleaved[last_base];
                    prev_r = if ch >= 2 { scratch_interleaved[last_base + 1] } else { prev_l };
                }

                // Push interleaved stereo f32 into lock-free SPSC ring
                let mut offset = 0usize;
                while offset < stereo_out.len() {
                    if ctrl_clone.cancel.load(Ordering::Acquire)
                        || ctrl_clone.seek_request_ms.load(Ordering::Acquire) != u64::MAX
                    {
                        break;
                    }
                    let (pushed, _) = producer.push_partial_slice(&stereo_out[offset..]);
                    if pushed.is_empty() {
                        thread::sleep(Duration::from_millis(2));
                    } else {
                        offset += pushed.len();
                    }
                }
            }
        })
        .map_err(|e| AudioError::Decode(format!("spawn decode thread failed: {e}")))
}

/// Async-safe decoder launcher: spawns the dedicated `"spotibai-decode"` OS thread FIRST so
/// `symphonia` probing, codec init, and initial seek never execute `block_on` on a Tokio worker.
pub async fn spawn_decoder_async(
    source: Box<dyn MediaSource>,
    mime_hint: Option<String>,
    ext_hint: Option<String>,
    start_position_ms: u64,
    producer: Producer<f32>,
    cancel: Arc<AtomicBool>,
) -> AudioResult<(DeckDecoderHandle, DecodedStreamInfo)> {
    let control = Arc::new(DecodeControl::new_with_cancel(cancel));
    let (tx, rx) = tokio::sync::oneshot::channel::<AudioResult<DecodedStreamInfo>>();
    let join = spawn_decode_thread_inner(
        source,
        mime_hint,
        ext_hint,
        start_position_ms,
        producer,
        control.clone(),
        Box::new(move |res| {
            let _ = tx.send(res);
        }),
    )?;

    match rx.await {
        Ok(Ok(info)) => Ok((DeckDecoderHandle { control, join: Some(join) }, info)),
        Ok(Err(e)) => {
            control.cancel.store(true, Ordering::Release);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = join.join();
            })
            .await;
            Err(e)
        }
        Err(_) => {
            control.cancel.store(true, Ordering::Release);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = join.join();
            })
            .await;
            Err(AudioError::Decode("decode thread exited during probe".into()))
        }
    }
}

/// Spawns a dedicated background decode thread writing 48 kHz interleaved stereo `f32`
/// into the wait-free SPSC `rtrb::Producer<f32>`.
/// All probing runs on the spawned OS thread, never on the caller's thread.
pub fn spawn_decoder(
    source: Box<dyn MediaSource>,
    mime_hint: Option<&str>,
    ext_hint: Option<&str>,
    start_position_ms: u64,
    producer: Producer<f32>,
) -> AudioResult<(DeckDecoderHandle, DecodedStreamInfo)> {
    let control = Arc::new(DecodeControl::default());
    let (tx, rx) = std::sync::mpsc::channel::<AudioResult<DecodedStreamInfo>>();
    let join = spawn_decode_thread_inner(
        source,
        mime_hint.map(str::to_string),
        ext_hint.map(str::to_string),
        start_position_ms,
        producer,
        control.clone(),
        Box::new(move |res| {
            let _ = tx.send(res);
        }),
    )?;

    match rx.recv() {
        Ok(Ok(info)) => Ok((DeckDecoderHandle { control, join: Some(join) }, info)),
        Ok(Err(e)) => {
            control.cancel.store(true, Ordering::Release);
            let _ = join.join();
            Err(e)
        }
        Err(_) => {
            control.cancel.store(true, Ordering::Release);
            let _ = join.join();
            Err(AudioError::Decode("decode thread exited during probe".into()))
        }
    }
}

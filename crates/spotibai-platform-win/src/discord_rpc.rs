use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use parking_lot::RwLock;
use regex::Regex;
use std::sync::LazyLock;
use tokio::runtime::Handle;
use tokio::sync::{watch, Notify};
use spotibai_core::{
    sanitize_artist_name, sanitize_track_title, DesktopPreferences, DiscordRpcActivityType,
    DiscordRpcStatus, DiscordRpcStatusState, PlaybackStatus, PlayerState, SearchSource, Track,
};

/// Default Discord Application Client ID (override via `SPOTIBAI_DISCORD_CLIENT_ID` or Settings).
pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1579796534587957282";

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

const MAX_IPC_FRAME_BYTES: usize = 64 * 1024;
const DISCORD_STR_MAX_BYTES: usize = 128;
const SEEK_DEBOUNCE_MS: u64 = 400;
const MIN_SAME_TRACK_INTERVAL_MS: i64 = 1500;
const BACKOFF_SECS: &[u64] = &[5, 15, 30, 60];

static GOOGLE_SIZE_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"=(?:w\d+-h\d+|s\d+)[^/?#]*$").unwrap());
static YT_LOW_THUMB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/(?:default|mqdefault)\.jpg$").unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscordRpcConfig {
    pub enabled: bool,
    pub activity_type: DiscordRpcActivityType,
    pub show_timestamps: bool,
    pub hide_when_paused: bool,
    pub show_source_button: bool,
    pub client_id: Option<String>,
}

impl Default for DiscordRpcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            activity_type: DiscordRpcActivityType::Listening,
            show_timestamps: true,
            hide_when_paused: false,
            show_source_button: false,
            client_id: None,
        }
    }
}

impl DiscordRpcConfig {
    pub fn from_prefs(prefs: &DesktopPreferences) -> Self {
        Self {
            enabled: prefs.discord_rpc_enabled,
            activity_type: prefs.discord_rpc_activity_type,
            show_timestamps: prefs.discord_rpc_show_timestamps,
            hide_when_paused: prefs.discord_rpc_hide_when_paused,
            show_source_button: prefs.discord_rpc_show_source_button,
            client_id: prefs.discord_rpc_client_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct DiscordPlaybackSnapshot {
    pub track: Option<Track>,
    pub status: PlaybackStatus,
    pub playing: bool,
    pub paused: bool,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub speed: f32,
}

impl DiscordPlaybackSnapshot {
    pub fn from_player_state(p: &PlayerState, speed: f32) -> Self {
        Self {
            track: p.current_track.clone(),
            status: p.status,
            playing: p.playing,
            paused: p.paused,
            position_ms: p.position_ms,
            duration_ms: if p.duration_ms > 0.0 {
                p.duration_ms
            } else {
                p.current_track.as_ref().map(|t| t.duration_ms).unwrap_or(0.0)
            },
            speed: if speed.is_finite() && speed > 0.0 { speed } else { 1.0 },
        }
    }
}

pub type DiscordStatusCallback = Arc<dyn Fn(DiscordRpcStatus) + Send + Sync>;

/// Returns `true` if `raw` is a valid Discord Application Client ID (17-22 ASCII digits).
pub fn is_valid_client_id(raw: &str) -> bool {
    let s = raw.trim();
    (17..=22).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

/// Resolves a valid Discord Application Client ID (17-22 ASCII digits) from:
/// 1. Explicit Settings override
/// 2. `SPOTIBAI_DISCORD_CLIENT_ID` environment variable
/// 3. `DEFAULT_DISCORD_CLIENT_ID` constant
pub fn resolve_client_id(override_id: Option<&str>) -> Option<String> {
    let valid = |raw: &str| -> Option<String> {
        let s = raw.trim();
        if is_valid_client_id(s) {
            Some(s.to_string())
        } else {
            None
        }
    };
    if let Some(o) = override_id.and_then(valid) {
        return Some(o);
    }
    if let Ok(env_id) = std::env::var("SPOTIBAI_DISCORD_CLIENT_ID") {
        if let Some(v) = valid(&env_id) {
            return Some(v);
        }
    }
    valid(DEFAULT_DISCORD_CLIENT_ID)
}

/// Encodes a Discord local IPC binary frame: `[u32 LE opcode][u32 LE length][UTF-8 JSON payload]`.
pub fn encode_ipc_frame(opcode: u32, payload: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(8 + payload.len());
    buf.extend_from_slice(&opcode.to_le_bytes());
    buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    buf.extend_from_slice(payload);
    buf
}

/// Decodes a Discord local IPC 8-byte header into `(opcode, length)`.
pub fn decode_ipc_frame_header(hdr: &[u8; 8]) -> (u32, u32) {
    let op = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    let len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
    (op, len)
}

/// UTF-8 char-boundary-safe truncation to `max_bytes` (appending `…` when truncated)
/// and padding strings shorter than 2 Unicode characters with NBSP so Discord never rejects them.
pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut s = if trimmed.len() <= max_bytes {
        trimmed.to_string()
    } else {
        let ellipsis = '…';
        let budget = max_bytes.saturating_sub(ellipsis.len_utf8());
        let mut end = 0usize;
        for (idx, ch) in trimmed.char_indices() {
            let next = idx + ch.len_utf8();
            if next > budget {
                break;
            }
            end = next;
        }
        let mut out = trimmed[..end].trim_end().to_string();
        out.push(ellipsis);
        out
    };
    if s.chars().count() < 2 {
        s.push('\u{00A0}');
    }
    s
}

/// Returns a crisp public HTTPS artwork URL safe for Discord's asset proxy,
/// rejecting local/loopback/data/file URLs and returning `None` for local music files.
pub fn resolve_discord_artwork_url(track: &Track) -> Option<String> {
    if track.source == SearchSource::Local || track.identifier.starts_with("local:") {
        return None;
    }
    let raw = track.artwork_url.as_deref()?.trim();
    if !raw.starts_with("https://") {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.contains("spotibai.localhost")
        || lower.contains("localhost")
        || lower.contains("127.0.0.1")
        || lower.starts_with("data:")
        || lower.starts_with("file:")
    {
        return None;
    }
    if lower.contains("lh3.googleusercontent.com") || lower.contains("yt3.ggpht.com") {
        if GOOGLE_SIZE_SUFFIX_RE.is_match(raw) {
            return Some(
                GOOGLE_SIZE_SUFFIX_RE
                    .replace(raw, "=w512-h512-l90-rj")
                    .to_string(),
            );
        }
        return Some(format!("{raw}=w512-h512-l90-rj"));
    }
    if lower.contains("i.ytimg.com/vi/") && YT_LOW_THUMB_RE.is_match(raw) {
        return Some(YT_LOW_THUMB_RE.replace(raw, "/hqdefault.jpg").to_string());
    }
    Some(raw.to_string())
}

/// Builds an optional minimalist source link button for public HTTPS tracks.
pub fn build_source_button(track: &Track) -> Option<serde_json::Value> {
    if track.source == SearchSource::Local || track.identifier.starts_with("local:") {
        return None;
    }
    let url = track
        .uri
        .as_deref()
        .map(str::trim)
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string)
        .or_else(|| match track.source {
            SearchSource::Youtube | SearchSource::Ytmusic => {
                let vid = track.identifier.strip_prefix("yt:").unwrap_or(&track.identifier);
                if vid.len() == 11 {
                    Some(format!("https://www.youtube.com/watch?v={vid}"))
                } else {
                    None
                }
            }
            _ => None,
        })?;
    let label = match track.source {
        SearchSource::Youtube | SearchSource::Ytmusic => "Listen on YouTube",
        SearchSource::Soundcloud => "Open on SoundCloud",
        SearchSource::Spotify => "Open on Spotify",
        _ => "Open Track",
    };
    Some(serde_json::json!({
        "label": label,
        "url": url,
    }))
}

/// Builds the Discord `SET_ACTIVITY` `activity` JSON object (`None` means `CLEAR_ACTIVITY`).
/// Uses Unix epoch **seconds** for `timestamps.start` / `timestamps.end` per Discord local IPC spec.
pub fn build_activity_payload(
    snap: &DiscordPlaybackSnapshot,
    cfg: &DiscordRpcConfig,
    now_unix_ms: i64,
) -> Option<serde_json::Value> {
    if !cfg.enabled {
        return None;
    }
    let track = snap.track.as_ref()?;
    if matches!(
        snap.status,
        PlaybackStatus::Idle | PlaybackStatus::Ended | PlaybackStatus::Error
    ) {
        return None;
    }
    let is_paused = snap.paused || snap.status == PlaybackStatus::Paused || !snap.playing;
    if is_paused && cfg.hide_when_paused {
        return None;
    }

    let activity_type: u8 = match cfg.activity_type {
        DiscordRpcActivityType::Listening => 2,
        DiscordRpcActivityType::Playing => 0,
    };

    let clean_title = sanitize_track_title(&track.title, Some(&track.author));
    let details_raw = if clean_title.is_empty() {
        "Unknown Track".to_string()
    } else {
        clean_title
    };
    let details = truncate_utf8_bytes(&details_raw, DISCORD_STR_MAX_BYTES);

    let clean_artist = sanitize_artist_name(&track.author);
    let clean_album = track
        .album
        .as_deref()
        .map(spotibai_core::strip_emojis)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let state_raw = if clean_artist.is_empty() || clean_artist == "Unknown Artist" {
        "Playing on Spotibai".to_string()
    } else if let Some(ref album) = clean_album {
        let combined = format!("{clean_artist} · {album}");
        if !album.eq_ignore_ascii_case(&details_raw) && combined.chars().count() <= 64 {
            combined
        } else {
            clean_artist.clone()
        }
    } else {
        clean_artist.clone()
    };
    let state = truncate_utf8_bytes(&state_raw, DISCORD_STR_MAX_BYTES);

    let art_url = resolve_discord_artwork_url(track);
    let using_logo_fallback = art_url.is_none();
    let large_image = art_url.unwrap_or_else(|| "spotibai_logo".to_string());
    let large_text = clean_album
        .as_deref()
        .map(|a| truncate_utf8_bytes(a, DISCORD_STR_MAX_BYTES))
        .unwrap_or_else(|| "Playing on Spotibai".to_string());

    let mut assets = serde_json::json!({
        "large_image": large_image,
        "large_text": large_text,
    });
    if is_paused {
        assets["small_image"] = "spotibai_paused".into();
        assets["small_text"] = "Paused on Spotibai".into();
    } else if !using_logo_fallback {
        assets["small_image"] = "spotibai_icon".into();
        assets["small_text"] = "Playing on Spotibai".into();
    }

    let mut activity = serde_json::json!({
        "type": activity_type,
        "details": details,
        "state": state,
        "assets": assets,
        "instance": false,
    });

    if !is_paused && cfg.show_timestamps {
        let duration_ms = if snap.duration_ms > 0.0 {
            snap.duration_ms
        } else {
            track.duration_ms
        };
        if duration_ms > 0.0 && !track.is_stream {
            let speed = snap.speed.clamp(0.5, 2.0) as f64;
            let pos = snap.position_ms.clamp(0.0, duration_ms);
            let remaining_real_ms = ((duration_ms - pos).max(0.0) / speed).round() as i64;
            let total_scaled_ms = (duration_ms / speed).round() as i64;
            let end_ms = now_unix_ms + remaining_real_ms;
            let start_ms = end_ms - total_scaled_ms;
            let start_sec = (start_ms / 1000).max(0);
            let end_sec = (end_ms / 1000).max(start_sec + 1);
            activity["timestamps"] = serde_json::json!({
                "start": start_sec,
                "end": end_sec,
            });
        } else {
            let start_sec = ((now_unix_ms - snap.position_ms.max(0.0) as i64) / 1000).max(0);
            activity["timestamps"] = serde_json::json!({
                "start": start_sec,
            });
        }
    }

    if cfg.show_source_button {
        if let Some(btn) = build_source_button(track) {
            activity["buttons"] = serde_json::json!([btn]);
        }
    }

    Some(activity)
}

fn activities_effectively_equal(
    prev: &Option<serde_json::Value>,
    next: &Option<serde_json::Value>,
) -> bool {
    match (prev, next) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            if a.get("type") != b.get("type")
                || a.get("details") != b.get("details")
                || a.get("state") != b.get("state")
                || a.get("assets") != b.get("assets")
                || a.get("buttons") != b.get("buttons")
            {
                return false;
            }
            match (a.get("timestamps"), b.get("timestamps")) {
                (None, None) => true,
                (Some(ta), Some(tb)) => {
                    let diff_ok = |k: &str| match (ta.get(k).and_then(|v| v.as_i64()), tb.get(k).and_then(|v| v.as_i64())) {
                        (Some(x), Some(y)) => (x - y).abs() <= 2,
                        (None, None) => true,
                        _ => false,
                    };
                    diff_ok("start") && diff_ok("end")
                }
                _ => false,
            }
        }
        _ => false,
    }
}

#[derive(Clone)]
struct SharedInput {
    cfg: DiscordRpcConfig,
    playback: DiscordPlaybackSnapshot,
    shutdown: bool,
}

#[derive(Clone)]
pub struct DiscordRpcController {
    tx: watch::Sender<SharedInput>,
    status: Arc<RwLock<DiscordRpcStatus>>,
    status_cb: Arc<RwLock<Option<DiscordStatusCallback>>>,
    shutdown_done: Arc<AtomicBool>,
    shutdown_notify: Arc<Notify>,
}

impl DiscordRpcController {
    pub fn new(runtime_handle: Handle, initial_cfg: DiscordRpcConfig) -> Self {
        let client_id_configured = resolve_client_id(initial_cfg.client_id.as_deref()).is_some();
        let initial_state = if !initial_cfg.enabled {
            DiscordRpcStatusState::Disabled
        } else if !client_id_configured {
            DiscordRpcStatusState::MissingClientId
        } else {
            DiscordRpcStatusState::DiscordNotRunning
        };
        let initial_status = DiscordRpcStatus {
            state: initial_state,
            client_id_configured,
            pipe_index: None,
            last_error: None,
            active_track_title: None,
        };
        let (tx, rx) = watch::channel(SharedInput {
            cfg: initial_cfg,
            playback: DiscordPlaybackSnapshot::default(),
            shutdown: false,
        });
        let controller = Self {
            tx,
            status: Arc::new(RwLock::new(initial_status)),
            status_cb: Arc::new(RwLock::new(None)),
            shutdown_done: Arc::new(AtomicBool::new(false)),
            shutdown_notify: Arc::new(Notify::new()),
        };

        #[cfg(windows)]
        {
            let status_ref = controller.status.clone();
            let cb_ref = controller.status_cb.clone();
            let done_ref = controller.shutdown_done.clone();
            let notify_ref = controller.shutdown_notify.clone();
            runtime_handle.spawn(async move {
                run_discord_ipc_loop(rx, status_ref, cb_ref).await;
                done_ref.store(true, Ordering::Release);
                notify_ref.notify_waiters();
            });
        }
        #[cfg(not(windows))]
        {
            let _ = (runtime_handle, rx);
            controller.shutdown_done.store(true, Ordering::Release);
        }

        controller
    }

    pub fn set_status_callback(&self, cb: DiscordStatusCallback) {
        *self.status_cb.write() = Some(cb);
    }

    pub fn status(&self) -> DiscordRpcStatus {
        self.status.read().clone()
    }

    pub fn update_config(&self, cfg: DiscordRpcConfig) {
        let _ = self.tx.send_modify(|s| {
            s.cfg = cfg;
        });
    }

    pub fn update_playback(&self, snap: DiscordPlaybackSnapshot) {
        let _ = self.tx.send_modify(|s| {
            s.playback = snap;
        });
    }

    /// Signals shutdown, clears Discord activity, closes the named pipe, and waits briefly
    /// (up to 250 ms) so no ghost status lingers after Spotibai exits.
    pub fn clear_and_shutdown_sync(&self) {
        let _ = self.tx.send_modify(|s| {
            s.cfg.enabled = false;
            s.playback = DiscordPlaybackSnapshot::default();
            s.shutdown = true;
        });
        let deadline = std::time::Instant::now() + Duration::from_millis(250);
        while !self.shutdown_done.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(windows)]
fn emit_status(
    status_ref: &Arc<RwLock<DiscordRpcStatus>>,
    cb_ref: &Arc<RwLock<Option<DiscordStatusCallback>>>,
    next: DiscordRpcStatus,
) {
    let changed = {
        let mut g = status_ref.write();
        if *g == next {
            false
        } else {
            *g = next.clone();
            true
        }
    };
    if changed {
        if let Some(cb) = cb_ref.read().clone() {
            cb(next);
        }
    }
}

#[cfg(windows)]
async fn write_ipc_frame(
    pipe: &mut tokio::net::windows::named_pipe::NamedPipeClient,
    opcode: u32,
    json: &serde_json::Value,
) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let payload = serde_json::to_vec(json).unwrap_or_default();
    let frame = encode_ipc_frame(opcode, &payload);
    tokio::time::timeout(Duration::from_secs(2), pipe.write_all(&frame))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "IPC write timeout"))??;
    Ok(())
}

#[cfg(windows)]
async fn read_ipc_frame(
    pipe: &mut tokio::net::windows::named_pipe::NamedPipeClient,
    timeout_dur: Duration,
) -> std::io::Result<(u32, serde_json::Value)> {
    use tokio::io::AsyncReadExt;
    let mut hdr = [0u8; 8];
    tokio::time::timeout(timeout_dur, pipe.read_exact(&mut hdr))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "IPC read timeout"))??;
    let (op, len) = decode_ipc_frame_header(&hdr);
    if len as usize > MAX_IPC_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "IPC frame exceeded 64 KiB cap",
        ));
    }
    let mut body = vec![0u8; len as usize];
    if len > 0 {
        tokio::time::timeout(timeout_dur, pipe.read_exact(&mut body))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "IPC body timeout"))??;
    }
    let val = serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
    Ok((op, val))
}

#[cfg(windows)]
async fn send_set_activity(
    pipe: &mut tokio::net::windows::named_pipe::NamedPipeClient,
    activity: Option<&serde_json::Value>,
) -> std::io::Result<()> {
    let cmd = serde_json::json!({
        "cmd": "SET_ACTIVITY",
        "args": {
            "pid": std::process::id(),
            "activity": activity,
        },
        "nonce": uuid::Uuid::new_v4().to_string(),
    });
    write_ipc_frame(pipe, OP_FRAME, &cmd).await
}

#[cfg(windows)]
async fn close_pipe_cleanly(pipe: &mut tokio::net::windows::named_pipe::NamedPipeClient) {
    let _ = tokio::time::timeout(Duration::from_millis(120), send_set_activity(pipe, None)).await;
    let _ = tokio::time::timeout(
        Duration::from_millis(80),
        write_ipc_frame(pipe, OP_CLOSE, &serde_json::json!({})),
    )
    .await;
}

#[cfg(windows)]
async fn connect_discord_pipe(
    client_id: &str,
) -> Result<(tokio::net::windows::named_pipe::NamedPipeClient, u8), String> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let mut last_err = "Discord Desktop not detected".to_string();
    for idx in 0u8..=9u8 {
        let pipe_path = format!(r"\\.\pipe\discord-ipc-{idx}");
        let mut pipe = match ClientOptions::new().open(&pipe_path) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let hs = serde_json::json!({
            "v": 1,
            "client_id": client_id,
        });
        if let Err(e) = write_ipc_frame(&mut pipe, OP_HANDSHAKE, &hs).await {
            last_err = format!("handshake write failed: {e}");
            continue;
        }
        match read_ipc_frame(&mut pipe, Duration::from_secs(3)).await {
            Ok((OP_FRAME, val)) => {
                let evt = val.get("evt").and_then(|v| v.as_str()).unwrap_or("");
                if evt == "READY" {
                    return Ok((pipe, idx));
                }
                if evt == "ERROR" {
                    let msg = val
                        .pointer("/data/message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Discord rejected handshake");
                    return Err(msg.to_string());
                }
                last_err = format!("unexpected handshake event: {evt}");
            }
            Ok((OP_CLOSE, _)) => {
                last_err = "Discord closed IPC pipe during handshake".into();
            }
            Err(e) => {
                last_err = format!("handshake read failed: {e}");
            }
            _ => {}
        }
    }
    Err(last_err)
}

#[cfg(windows)]
async fn run_discord_ipc_loop(
    mut rx: watch::Receiver<SharedInput>,
    status_ref: Arc<RwLock<DiscordRpcStatus>>,
    cb_ref: Arc<RwLock<Option<DiscordStatusCallback>>>,
) {
    let mut backoff_idx = 0usize;
    let mut pipe_opt: Option<(tokio::net::windows::named_pipe::NamedPipeClient, u8, String)> = None;
    let mut last_sent_activity: Option<serde_json::Value> = None;
    let mut last_sent_track_id: Option<String> = None;
    let mut last_sent_at_ms: i64 = 0;

    loop {
        let input = rx.borrow().clone();
        if input.shutdown {
            if let Some((mut pipe, _, _)) = pipe_opt.take() {
                close_pipe_cleanly(&mut pipe).await;
            }
            emit_status(
                &status_ref,
                &cb_ref,
                DiscordRpcStatus {
                    state: DiscordRpcStatusState::Disabled,
                    client_id_configured: resolve_client_id(input.cfg.client_id.as_deref()).is_some(),
                    pipe_index: None,
                    last_error: None,
                    active_track_title: None,
                },
            );
            return;
        }

        let resolved_id = resolve_client_id(input.cfg.client_id.as_deref());
        if !input.cfg.enabled {
            if let Some((mut pipe, _, _)) = pipe_opt.take() {
                close_pipe_cleanly(&mut pipe).await;
            }
            last_sent_activity = None;
            last_sent_track_id = None;
            backoff_idx = 0;
            emit_status(
                &status_ref,
                &cb_ref,
                DiscordRpcStatus {
                    state: DiscordRpcStatusState::Disabled,
                    client_id_configured: resolved_id.is_some(),
                    pipe_index: None,
                    last_error: None,
                    active_track_title: None,
                },
            );
            if rx.changed().await.is_err() {
                return;
            }
            continue;
        }

        let Some(client_id) = resolved_id else {
            if let Some((mut pipe, _, _)) = pipe_opt.take() {
                close_pipe_cleanly(&mut pipe).await;
            }
            last_sent_activity = None;
            last_sent_track_id = None;
            emit_status(
                &status_ref,
                &cb_ref,
                DiscordRpcStatus {
                    state: DiscordRpcStatusState::MissingClientId,
                    client_id_configured: false,
                    pipe_index: None,
                    last_error: None,
                    active_track_title: None,
                },
            );
            if rx.changed().await.is_err() {
                return;
            }
            continue;
        };

        // Reconnect if client_id changed
        if let Some((_, _, ref active_id)) = pipe_opt {
            if active_id != &client_id {
                if let Some((mut pipe, _, _)) = pipe_opt.take() {
                    close_pipe_cleanly(&mut pipe).await;
                }
                last_sent_activity = None;
                last_sent_track_id = None;
            }
        }

        // Connect if not connected
        if pipe_opt.is_none() {
            match connect_discord_pipe(&client_id).await {
                Ok((pipe, idx)) => {
                    tracing::debug!("Discord IPC connected on pipe {idx}");
                    pipe_opt = Some((pipe, idx, client_id.clone()));
                    backoff_idx = 0;
                    last_sent_activity = None;
                    last_sent_track_id = None;
                    emit_status(
                        &status_ref,
                        &cb_ref,
                        DiscordRpcStatus {
                            state: DiscordRpcStatusState::Connected,
                            client_id_configured: true,
                            pipe_index: Some(idx),
                            last_error: None,
                            active_track_title: None,
                        },
                    );
                }
                Err(msg) => {
                    let is_not_running = msg.contains("not detected");
                    emit_status(
                        &status_ref,
                        &cb_ref,
                        DiscordRpcStatus {
                            state: if is_not_running {
                                DiscordRpcStatusState::DiscordNotRunning
                            } else {
                                DiscordRpcStatusState::Error
                            },
                            client_id_configured: true,
                            pipe_index: None,
                            last_error: if is_not_running { None } else { Some(msg) },
                            active_track_title: None,
                        },
                    );
                    let wait = BACKOFF_SECS[backoff_idx.min(BACKOFF_SECS.len() - 1)];
                    backoff_idx = (backoff_idx + 1).min(BACKOFF_SECS.len() - 1);
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
                        ch = rx.changed() => {
                            if ch.is_err() {
                                return;
                            }
                            backoff_idx = 0;
                        }
                    }
                    continue;
                }
            }
        }

        // Connected: compute desired activity & apply rate-limit / scrubbing guard
        let now_ms = chrono::Utc::now().timestamp_millis();
        let desired = build_activity_payload(&input.playback, &input.cfg, now_ms);
        let desired_track_id = if desired.is_some() {
            input.playback.track.as_ref().map(|t| t.identifier.clone())
        } else {
            None
        };
        let same_track = desired_track_id == last_sent_track_id;
        let active_title = desired
            .as_ref()
            .and_then(|v| v.get("details").and_then(|d| d.as_str()).map(str::to_string));

        if !activities_effectively_equal(&last_sent_activity, &desired) {
            if same_track && desired.is_some() {
                let elapsed = now_ms - last_sent_at_ms;
                let wait_ms = (MIN_SAME_TRACK_INTERVAL_MS - elapsed).max(0) as u64;
                if wait_ms > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(wait_ms.max(SEEK_DEBOUNCE_MS))) => {}
                        ch = rx.changed() => {
                            if ch.is_err() {
                                if let Some((mut p, _, _)) = pipe_opt.take() {
                                    close_pipe_cleanly(&mut p).await;
                                }
                                return;
                            }
                            continue;
                        }
                    }
                }
            }

            let recheck = rx.borrow().clone();
            if recheck.shutdown {
                if let Some((mut p, _, _)) = pipe_opt.take() {
                    close_pipe_cleanly(&mut p).await;
                }
                return;
            }
            let send_now_ms = chrono::Utc::now().timestamp_millis();
            let final_activity = build_activity_payload(&recheck.playback, &recheck.cfg, send_now_ms);
            if let Some((ref mut pipe, idx, _)) = pipe_opt {
                match send_set_activity(pipe, final_activity.as_ref()).await {
                    Ok(()) => {
                        last_sent_activity = final_activity.clone();
                        last_sent_track_id = if final_activity.is_some() {
                            recheck.playback.track.as_ref().map(|t| t.identifier.clone())
                        } else {
                            None
                        };
                        last_sent_at_ms = send_now_ms;
                        emit_status(
                            &status_ref,
                            &cb_ref,
                            DiscordRpcStatus {
                                state: DiscordRpcStatusState::Connected,
                                client_id_configured: true,
                                pipe_index: Some(idx),
                                last_error: None,
                                active_track_title: final_activity
                                    .as_ref()
                                    .and_then(|v| v.get("details").and_then(|d| d.as_str()).map(str::to_string)),
                            },
                        );
                    }
                    Err(e) => {
                        tracing::debug!("Discord IPC write error ({e}); reconnecting");
                        pipe_opt = None;
                        last_sent_activity = None;
                        last_sent_track_id = None;
                        continue;
                    }
                }
            }
        } else if let Some((_, idx, _)) = pipe_opt {
            emit_status(
                &status_ref,
                &cb_ref,
                DiscordRpcStatus {
                    state: DiscordRpcStatusState::Connected,
                    client_id_configured: true,
                    pipe_index: Some(idx),
                    last_error: None,
                    active_track_title: active_title,
                },
            );
        }

        // Wait cleanly for either next state/config change OR incoming Discord frame (Ping/Close)
        let disconnected = if let Some((ref mut pipe, _, _)) = pipe_opt {
            use tokio::io::AsyncReadExt;
            let mut hdr = [0u8; 8];
            tokio::select! {
                ch = rx.changed() => {
                    if ch.is_err() {
                        close_pipe_cleanly(pipe).await;
                        return;
                    }
                    false
                }
                rd = pipe.read_exact(&mut hdr) => {
                    match rd {
                        Ok(_) => {
                            let (op, len) = decode_ipc_frame_header(&hdr);
                            if len as usize > MAX_IPC_FRAME_BYTES {
                                true
                            } else {
                                let mut body = vec![0u8; len as usize];
                                let body_ok = if len == 0 {
                                    true
                                } else {
                                    tokio::time::timeout(Duration::from_secs(2), pipe.read_exact(&mut body))
                                        .await
                                        .is_ok_and(|r| r.is_ok())
                                };
                                if !body_ok {
                                    true
                                } else if op == OP_PING {
                                    let pong = encode_ipc_frame(OP_PONG, &body);
                                    use tokio::io::AsyncWriteExt;
                                    pipe.write_all(&pong).await.is_err()
                                } else {
                                    op == OP_CLOSE
                                }
                            }
                        }
                        Err(_) => true,
                    }
                }
            }
        } else {
            false
        };
        if disconnected {
            pipe_opt = None;
            last_sent_activity = None;
            last_sent_track_id = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_track(source: SearchSource, id: &str, title: &str, author: &str) -> Track {
        Track {
            queue_item_id: None,
            encoded: String::new(),
            identifier: id.into(),
            title: title.into(),
            author: author.into(),
            duration_ms: 200_000.0,
            is_stream: false,
            is_seekable: true,
            uri: Some("https://www.youtube.com/watch?v=dQw4w9WgXcQ".into()),
            artwork_url: Some("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj".into()),
            source,
            isrc: None,
            album: Some("Whenever You Need Somebody".into()),
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        }
    }

    #[test]
    fn ipc_framing_roundtrips_opcode_and_length() {
        let payload = br#"{"v":1,"client_id":"123456789012345678"}"#;
        let frame = encode_ipc_frame(OP_HANDSHAKE, payload);
        assert_eq!(frame.len(), 8 + payload.len());
        let hdr: [u8; 8] = frame[..8].try_into().unwrap();
        let (op, len) = decode_ipc_frame_header(&hdr);
        assert_eq!(op, OP_HANDSHAKE);
        assert_eq!(len as usize, payload.len());
        assert_eq!(&frame[8..], payload);
    }

    #[test]
    fn truncate_utf8_bytes_handles_multibyte_and_short_strings() {
        assert_eq!(truncate_utf8_bytes("A", 128), "A\u{00A0}");
        let long_jp = "夜に駆ける".repeat(20); // > 128 bytes
        let truncated = truncate_utf8_bytes(&long_jp, 128);
        assert!(truncated.len() <= 128);
        assert!(truncated.ends_with('…'));
        assert!(std::str::from_utf8(truncated.as_bytes()).is_ok());
    }

    #[test]
    fn artwork_url_upgrades_google_and_blocks_local_urls() {
        let yt = sample_track(SearchSource::Ytmusic, "yt:dQw4w9WgXcQ", "Song", "Artist");
        assert_eq!(
            resolve_discord_artwork_url(&yt).as_deref(),
            Some("https://lh3.googleusercontent.com/abc=w512-h512-l90-rj")
        );

        let mut local_http = yt.clone();
        local_http.artwork_url = Some("http://spotibai.localhost/artwork/abc".into());
        assert_eq!(resolve_discord_artwork_url(&local_http), None);

        let mut data_url = yt.clone();
        data_url.artwork_url = Some("data:image/png;base64,AAAA".into());
        assert_eq!(resolve_discord_artwork_url(&data_url), None);

        let local_track = sample_track(SearchSource::Local, "local:C:/Music/song.flac", "FLAC Song", "Artist");
        assert_eq!(resolve_discord_artwork_url(&local_track), None);
    }

    #[test]
    fn build_activity_payload_covers_listening_playing_local_paused_speed_and_buttons() {
        let now_ms = 1_700_000_000_000i64;
        let track = sample_track(
            SearchSource::Ytmusic,
            "yt:dQw4w9WgXcQ",
            "Never Gonna Give You Up (Official Music Video) 🔥",
            "Rick Astley - Topic",
        );
        let snap = DiscordPlaybackSnapshot {
            track: Some(track.clone()),
            status: PlaybackStatus::Playing,
            playing: true,
            paused: false,
            position_ms: 40_000.0,
            duration_ms: 200_000.0,
            speed: 2.0,
        };
        let cfg = DiscordRpcConfig {
            enabled: true,
            activity_type: DiscordRpcActivityType::Listening,
            show_timestamps: true,
            hide_when_paused: false,
            show_source_button: true,
            client_id: Some("123456789012345678".into()),
        };

        let act = build_activity_payload(&snap, &cfg, now_ms).expect("activity expected");
        assert_eq!(act["type"], 2);
        assert_eq!(act["details"], "Never Gonna Give You Up");
        assert_eq!(act["state"], "Rick Astley · Whenever You Need Somebody");
        assert_eq!(
            act["assets"]["large_image"],
            "https://lh3.googleusercontent.com/abc=w512-h512-l90-rj"
        );
        assert_eq!(act["assets"]["small_image"], "spotibai_icon");
        assert_eq!(act["assets"]["small_text"], "Playing on Spotibai");
        // At 2.0x speed, 160s remaining -> 80s real remaining; total 100s real duration
        assert_eq!(act["timestamps"]["end"], 1_700_000_080);
        assert_eq!(act["timestamps"]["start"], 1_699_999_980);
        assert_eq!(act["buttons"][0]["label"], "Listen on YouTube");

        // Local file: uses spotibai_logo with NO small_image logo-on-logo duplication when playing
        let local_snap = DiscordPlaybackSnapshot {
            track: Some(sample_track(SearchSource::Local, "local:a.flac", "Local", "Unknown Artist")),
            ..snap.clone()
        };
        let local_act = build_activity_payload(&local_snap, &cfg, now_ms).unwrap();
        assert_eq!(local_act["assets"]["large_image"], "spotibai_logo");
        assert!(local_act["assets"].get("small_image").is_none());
        assert_eq!(local_act["state"], "Playing on Spotibai");
        assert!(local_act.get("buttons").is_none());

        // Paused: timestamps omitted, small_image becomes spotibai_paused
        let paused_snap = DiscordPlaybackSnapshot {
            status: PlaybackStatus::Paused,
            playing: false,
            paused: true,
            ..snap.clone()
        };
        let paused_act = build_activity_payload(&paused_snap, &cfg, now_ms).unwrap();
        assert!(paused_act.get("timestamps").is_none());
        assert_eq!(paused_act["assets"]["small_image"], "spotibai_paused");
        assert_eq!(paused_act["assets"]["small_text"], "Paused on Spotibai");

        // Hide when paused: returns None (CLEAR_ACTIVITY)
        let hide_cfg = DiscordRpcConfig { hide_when_paused: true, ..cfg.clone() };
        assert!(build_activity_payload(&paused_snap, &hide_cfg, now_ms).is_none());
    }

    #[test]
    fn resolve_client_id_validates_digits() {
        assert!(is_valid_client_id(DEFAULT_DISCORD_CLIENT_ID));
        assert!(!is_valid_client_id("short"));
        assert!(!is_valid_client_id("not-digits-12345678"));
        assert_eq!(resolve_client_id(None).as_deref(), Some("1579796534587957282"));
        assert_eq!(resolve_client_id(Some("123456789012345678")).as_deref(), Some("123456789012345678"));
        assert_eq!(resolve_client_id(Some("short")).as_deref(), Some("1579796534587957282"));
    }
}

use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use sha1::{Digest, Sha1};
use tauri::http::{header, Response, StatusCode};
use tokio::sync::Notify;
use spotibai_core::TexturePreset;
use spotibai_platform_win::AppPaths;
use crate::image_baker::{generate_texture_tile_png, resize_artwork_bucket};
use crate::state::AppState;

const MAX_REMOTE_ART_BYTES: usize = 6 * 1024 * 1024;
const MAX_ARTWORK_DISK_BYTES: u64 = 150 * 1024 * 1024;

/// Rejects non-HTTP(S) schemes and loopback/private/link-local SSRF targets.
pub fn is_safe_remote_art_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if !matches!(parsed.scheme(), "https" | "http") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
    {
        return false;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                !(v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.octets()[0] == 0)
            }
            IpAddr::V6(v6) => {
                !(v6.is_loopback()
                    || v6.is_unspecified()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80)
            }
        };
    }
    true
}

/// Snaps requested artwork sizes into fixed disk-cache buckets (`160`, `280`, `544`).
/// Using `160` as the smallest bucket keeps 16:9 YouTube thumbs at `160x90`, avoiding
/// false `120x90` placeholder detection while keeping decoded RGBA under ~57 KB.
pub fn snap_remote_art_bucket(size: u32) -> u32 {
    if size <= 160 {
        160
    } else if size <= 320 {
        280
    } else {
        544
    }
}

pub fn remote_art_filename(url: &str, bucket: u32) -> String {
    let hash = hex::encode(Sha1::digest(url.as_bytes()));
    format!("remote-{}-{bucket}.webp", &hash[..20])
}

pub fn cached_remote_art_path(state: &AppState, url: &str, size: u32) -> Option<PathBuf> {
    let bucket = snap_remote_art_bucket(size);
    let path = state.paths.artwork_cache_dir.join(remote_art_filename(url, bucket));
    path.is_file().then_some(path)
}

/// Async handler for `spotibai://localhost/...` (`http://spotibai.localhost/...` on Windows).
/// Keeps network fetches off blocking threads and only uses `spawn_blocking` for disk/image work.
pub async fn handle_protocol_request_async(
    state: AppState,
    uri: tauri::http::Uri,
) -> Response<Vec<u8>> {
    if uri.path() == "/remote-art" {
        let query = uri.query().unwrap_or("").to_string();
        return handle_remote_art_request(state, &query).await;
    }
    tokio::task::spawn_blocking(move || handle_protocol_request(&state, &uri))
        .await
        .unwrap_or_else(|_| not_found())
}

async fn handle_remote_art_request(state: AppState, query: &str) -> Response<Vec<u8>> {
    let mut target_url: Option<String> = None;
    let mut req_size: u32 = 280;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "url" {
            target_url = Some(v.into_owned());
        } else if k == "size" {
            if let Ok(n) = v.parse::<u32>() {
                req_size = n;
            }
        }
    }
    let Some(remote_url) = target_url else {
        return not_found();
    };
    if !is_safe_remote_art_url(&remote_url) {
        return not_found();
    }

    let bucket = snap_remote_art_bucket(req_size);
    let fname = remote_art_filename(&remote_url, bucket);
    let cache_path = state.paths.artwork_cache_dir.join(&fname);
    if let Ok(bytes) = tokio::fs::read(&cache_path).await {
        if !bytes.is_empty() {
            return ok_response_immutable(bytes, "image/webp");
        }
    }

    // Deduplicate concurrent fetches for the exact same (url, bucket)
    let inflight_key = fname.clone();
    let (is_leader, notify) = {
        let mut map = state.remote_art_inflight.lock();
        if let Some(existing) = map.get(&inflight_key) {
            (false, existing.clone())
        } else {
            let n = Arc::new(Notify::new());
            map.insert(inflight_key.clone(), n.clone());
            (true, n)
        }
    };

    if !is_leader {
        let _ = tokio::time::timeout(Duration::from_secs(7), notify.notified()).await;
        if let Ok(bytes) = tokio::fs::read(&cache_path).await {
            if !bytes.is_empty() {
                return ok_response_immutable(bytes, "image/webp");
            }
        }
        return not_found();
    }

    struct InflightGuard {
        state: AppState,
        key: String,
        notify: Arc<Notify>,
    }
    impl Drop for InflightGuard {
        fn drop(&mut self) {
            self.state.remote_art_inflight.lock().remove(&self.key);
            self.notify.notify_waiters();
        }
    }
    let _guard = InflightGuard {
        state: state.clone(),
        key: inflight_key,
        notify,
    };

    let resp = match state
        .sources
        .http
        .get(&remote_url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return not_found(),
    };
    if resp.content_length().is_some_and(|l| l > MAX_REMOTE_ART_BYTES as u64) {
        return not_found();
    }
    let Ok(raw) = resp.bytes().await else {
        return not_found();
    };
    if raw.is_empty() || raw.len() > MAX_REMOTE_ART_BYTES {
        return not_found();
    }

    let raw_vec = raw.to_vec();
    let cache_path_write = cache_path.clone();
    let st_prune = state.clone();
    let resized = tokio::task::spawn_blocking(move || {
        let webp = resize_artwork_bucket(&raw_vec, bucket).ok()?;
        let part = cache_path_write.with_extension("webp.part");
        if fs::write(&part, &webp).is_ok() {
            let _ = fs::rename(&part, &cache_path_write);
            let n = st_prune.remote_art_writes.fetch_add(1, Ordering::Relaxed) + 1;
            if n % 50 == 0 {
                st_prune.sources.media_cache.prune_artwork_dir(MAX_ARTWORK_DISK_BYTES);
            }
        }
        Some(webp)
    })
    .await
    .ok()
    .flatten();

    match resized {
        Some(bytes) => ok_response_immutable(bytes, "image/webp"),
        None => not_found(),
    }
}

/// Handles `spotibai://localhost/...` (`http://spotibai.localhost/...` on Windows WebView2)
/// serving disk-cached artwork, custom backgrounds, avatars, and pre-baked texture tiles
/// with zero base64 overhead.
pub fn handle_protocol_request(
    state: &AppState,
    uri: &tauri::http::Uri,
) -> Response<Vec<u8>> {
    let path = uri.path();
    let query = uri.query().unwrap_or("");

    // 1. Local track cover art: /api/local/artwork/<file_id>
    if let Some(file_id) = path.strip_prefix("/api/local/artwork/") {
        let clean = file_id.split('/').next().unwrap_or("");
        if let Some((bytes, mime)) = state.sources.local_music.get_artwork(clean) {
            let final_bytes = if let Some(sz) = parse_query_u32(query, "size") {
                resize_artwork_bucket(&bytes, sz).unwrap_or(bytes)
            } else {
                bytes
            };
            return ok_response(final_bytes, &mime);
        }
        return not_found();
    }

    // 2. Cached remote artwork: /artwork/<file_name>
    if let Some(fname) = path.strip_prefix("/artwork/") {
        if let Some(full) = AppPaths::ensure_safe_child(&state.paths.artwork_cache_dir, fname) {
            if let Ok(bytes) = fs::read(&full) {
                let mime = guess_mime(&full);
                if let Some(sz) = parse_query_u32(query, "size") {
                    if let Ok(resized) = resize_artwork_bucket(&bytes, sz) {
                        return ok_response(resized, "image/webp");
                    }
                }
                return ok_response(bytes, mime);
            }
        }
        return not_found();
    }

    // 3. Custom background: /background/<profile_id>/<file_name>
    if let Some(rest) = path.strip_prefix("/background/") {
        let mut parts = rest.splitn(2, '/');
        if let (Some(pid), Some(fname)) = (parts.next(), parts.next()) {
            if let Some(dir) = state.paths.profile_backgrounds_dir(pid) {
                if let Some(full) = AppPaths::ensure_safe_child(&dir, fname) {
                    if let Ok(bytes) = fs::read(&full) {
                        return ok_response(bytes, guess_mime(&full));
                    }
                }
            }
        }
        return not_found();
    }

    // 4. Profile avatar: /avatar/<profile_id>/<file_name>
    if let Some(rest) = path.strip_prefix("/avatar/") {
        let mut parts = rest.splitn(2, '/');
        if let (Some(pid), Some(fname)) = (parts.next(), parts.next()) {
            if let Some(dir) = state.paths.profile_dir(pid) {
                if let Some(full) = AppPaths::ensure_safe_child(&dir, fname) {
                    if let Ok(bytes) = fs::read(&full) {
                        return ok_response(bytes, guess_mime(&full));
                    }
                }
            }
        }
        return not_found();
    }

    // 5. Procedural texture tile PNG: /texture/<preset>?dark=0|1
    if let Some(preset_s) = path.strip_prefix("/texture/") {
        let dark = parse_query_str(query, "dark").is_some_and(|v| v == "1" || v == "true");
        if let Some(preset) = TexturePreset::parse(preset_s) {
            if let Some(png) = generate_texture_tile_png(preset, dark) {
                return ok_response(png, "image/png");
            }
        }
        return not_found();
    }

    not_found()
}

fn ok_response_immutable(body: Vec<u8>, mime: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "public, max-age=604800, immutable")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn ok_response(body: Vec<u8>, mime: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "public, max-age=86400")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn guess_mime(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "jpg" | "jpeg" => "image/jpeg",
        _ => "application/octet-stream",
    }
}

fn parse_query_str<'a>(q: &'a str, key: &str) -> Option<&'a str> {
    q.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k == key { Some(v) } else { None }
    })
}

fn parse_query_u32(q: &str, key: &str) -> Option<u32> {
    parse_query_str(q, key)?.parse::<u32>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_art_ssrf_guard_blocks_private_and_loopback() {
        assert!(!is_safe_remote_art_url("http://127.0.0.1:8080/x.png"));
        assert!(!is_safe_remote_art_url("http://localhost/secret"));
        assert!(!is_safe_remote_art_url("http://10.0.0.1/a.jpg"));
        assert!(!is_safe_remote_art_url("http://192.168.1.1/a.jpg"));
        assert!(!is_safe_remote_art_url("http://172.16.5.4/a.jpg"));
        assert!(!is_safe_remote_art_url("http://169.254.169.254/latest/meta-data"));
        assert!(!is_safe_remote_art_url("http://[::1]/a.jpg"));
        assert!(!is_safe_remote_art_url("file:///C:/Windows/win.ini"));
        assert!(is_safe_remote_art_url("https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg"));
        assert!(is_safe_remote_art_url("https://lh3.googleusercontent.com/abc=w280-h280-l90-rj"));
    }

    #[test]
    fn remote_art_bucket_snapping_bounds_sizes() {
        assert_eq!(snap_remote_art_bucket(56), 160);
        assert_eq!(snap_remote_art_bucket(160), 160);
        assert_eq!(snap_remote_art_bucket(240), 280);
        assert_eq!(snap_remote_art_bucket(320), 280);
        assert_eq!(snap_remote_art_bucket(544), 544);
        assert_eq!(snap_remote_art_bucket(1280), 544);
    }
}

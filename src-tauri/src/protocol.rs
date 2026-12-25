use std::fs;
use tauri::http::{header, Response, StatusCode};
use spotibai_core::TexturePreset;
use spotibai_platform_win::AppPaths;
use crate::image_baker::{generate_texture_tile_png, resize_artwork_bucket};
use crate::state::AppState;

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

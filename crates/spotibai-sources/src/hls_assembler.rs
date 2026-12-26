use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use futures_util::stream::{self, StreamExt};
use reqwest::Client;
use sha1::{Digest, Sha1};
use url::Url;
use crate::error::{SourceError, SourceResult};

const MAX_RAM_BYTES: usize = 4 * 1024 * 1024; // Spill tracks > 4 MiB directly to disk temp file
const LARGE_PLAYLIST_SEGMENTS: usize = 240;
const CONCURRENCY: usize = 10;

pub enum AssembledHlsAsset {
    Memory(Arc<[u8]>),
    TempFile(PathBuf),
}

impl Drop for AssembledHlsAsset {
    fn drop(&mut self) {
        if let Self::TempFile(path) = self {
            let _ = fs::remove_file(path);
        }
    }
}

#[derive(Clone)]
pub struct HlsAssembler {
    http: Client,
    temp_dir: PathBuf,
}

impl HlsAssembler {
    pub fn new(http: Client, temp_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&temp_dir);
        Self { http, temp_dir }
    }

    pub async fn assemble(&self, playlist_url: &str) -> SourceResult<AssembledHlsAsset> {
        let mut target_url = playlist_url.to_string();
        let mut text = self.fetch_text(&target_url).await?;

        // Master playlist: select highest BANDWIDTH variant
        if text.contains("#EXT-X-STREAM-INF") {
            if let Some(best_variant) = pick_highest_bandwidth_variant(&text, &target_url) {
                target_url = best_variant;
                text = self.fetch_text(&target_url).await?;
            }
        }

        let init_url = parse_ext_x_map(&text, &target_url);
        let seg_urls = parse_media_segments(&text, &target_url);
        if seg_urls.is_empty() {
            return Err(SourceError::NoStream("HLS playlist had no media segments".into()));
        }

        let mut all_urls = Vec::with_capacity(seg_urls.len() + usize::from(init_url.is_some()));
        if let Some(i) = init_url {
            all_urls.push(i);
        }
        all_urls.extend(seg_urls);

        // Long mixes stream directly to disk (zero RAM spike)
        if all_urls.len() > LARGE_PLAYLIST_SEGMENTS {
            return self.assemble_to_file(playlist_url, &all_urls).await;
        }

        // Parallel fetch with 1 retry (403/410 fail fast so caller escalates to yt-dlp)
        let client = self.http.clone();
        let chunks: Vec<SourceResult<Vec<u8>>> = stream::iter(all_urls.clone().into_iter())
            .map(|u| {
                let c = client.clone();
                async move { fetch_segment_with_retry(&c, &u).await }
            })
            .buffered(CONCURRENCY)
            .collect()
            .await;

        let mut total_bytes = 0usize;
        let mut ok_chunks = Vec::with_capacity(chunks.len());
        for ch in chunks {
            let b = ch?;
            total_bytes += b.len();
            ok_chunks.push(b);
        }

        if total_bytes > MAX_RAM_BYTES {
            let out_path = self.make_temp_path(playlist_url);
            let mut f = File::create(&out_path)?;
            for b in ok_chunks {
                f.write_all(&b)?;
            }
            f.flush()?;
            return Ok(AssembledHlsAsset::TempFile(out_path));
        }

        let mut combined = Vec::with_capacity(total_bytes);
        for b in ok_chunks {
            combined.extend_from_slice(&b);
        }
        Ok(AssembledHlsAsset::Memory(Arc::from(combined)))
    }

    async fn assemble_to_file(&self, key: &str, urls: &[String]) -> SourceResult<AssembledHlsAsset> {
        let out_path = self.make_temp_path(key);
        let mut file = File::create(&out_path)?;
        for batch in urls.chunks(8) {
            let client = self.http.clone();
            let results: Vec<SourceResult<Vec<u8>>> = stream::iter(batch.iter().cloned())
                .map(|u| {
                    let c = client.clone();
                    async move { fetch_segment_with_retry(&c, &u).await }
                })
                .buffered(8)
                .collect()
                .await;
            for r in results {
                match r {
                    Ok(bytes) => file.write_all(&bytes)?,
                    Err(e) => {
                        drop(file);
                        let _ = fs::remove_file(&out_path);
                        return Err(e);
                    }
                }
            }
        }
        file.flush()?;
        Ok(AssembledHlsAsset::TempFile(out_path))
    }

    fn make_temp_path(&self, key: &str) -> PathBuf {
        let hash = hex::encode(Sha1::digest(key.as_bytes()));
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        self.temp_dir.join(format!("hls-{}-{ts}.m4a", &hash[..16]))
    }

    async fn fetch_text(&self, url: &str) -> SourceResult<String> {
        let resp = self.http.get(url).timeout(Duration::from_secs(12)).send().await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(SourceError::HttpStatus {
                status: status.as_u16(),
                message: format!("HLS playlist HTTP {}", status.as_u16()),
            });
        }
        Ok(resp.text().await?)
    }
}

async fn fetch_segment_with_retry(http: &Client, url: &str) -> SourceResult<Vec<u8>> {
    for attempt in 0..2 {
        let resp = http.get(url).timeout(Duration::from_secs(12)).send().await;
        match resp {
            Ok(r) => {
                let code = r.status().as_u16();
                if matches!(code, 403 | 410) {
                    return Err(SourceError::HttpStatus {
                        status: code,
                        message: format!("HLS segment expired/forbidden ({code})"),
                    });
                }
                if r.status().is_success() {
                    return Ok(r.bytes().await?.to_vec());
                }
                if attempt == 1 {
                    return Err(SourceError::HttpStatus {
                        status: code,
                        message: format!("HLS segment failed HTTP {code}"),
                    });
                }
            }
            Err(e) => {
                if attempt == 1 {
                    return Err(e.into());
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    unreachable!()
}

fn resolve_rel(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    Url::parse(base)
        .and_then(|b| b.join(rel))
        .map(|u| u.to_string())
        .unwrap_or_else(|_| rel.to_string())
}

fn pick_highest_bandwidth_variant(m3u8: &str, base: &str) -> Option<String> {
    let mut best: Option<(u64, String)> = None;
    let lines: Vec<&str> = m3u8.lines().map(str::trim).collect();
    for i in 0..lines.len() {
        if let Some(rest) = lines[i].strip_prefix("#EXT-X-STREAM-INF:") {
            let bw = rest
                .split(',')
                .find_map(|p| p.trim().strip_prefix("BANDWIDTH="))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            if let Some(next) = lines.get(i + 1) {
                if !next.is_empty() && !next.starts_with('#') {
                    let resolved = resolve_rel(base, next);
                    if best.as_ref().is_none_or(|(b, _)| bw >= *b) {
                        best = Some((bw, resolved));
                    }
                }
            }
        }
    }
    best.map(|(_, u)| u)
}

fn parse_ext_x_map(m3u8: &str, base: &str) -> Option<String> {
    for line in m3u8.lines() {
        if let Some(rest) = line.trim().strip_prefix("#EXT-X-MAP:") {
            if let Some(start) = rest.find("URI=\"") {
                let tail = &rest[start + 5..];
                if let Some(end) = tail.find('"') {
                    return Some(resolve_rel(base, &tail[..end]));
                }
            }
        }
    }
    None
}

fn parse_media_segments(m3u8: &str, base: &str) -> Vec<String> {
    m3u8.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| resolve_rel(base, l))
        .collect()
}

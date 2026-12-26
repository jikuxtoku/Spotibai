use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use bytes::Bytes;
use memmap2::Mmap;
use reqwest::Client;
use symphonia::core::io::MediaSource;
use tokio::runtime::Handle;

const HTTP_CHUNK_BYTES: u64 = 512 * 1024; // Bounded 512 KiB upstream Range chunk (1 MiB max / 2 decks)
const FILE_BUF_BYTES: usize = 64 * 1024;

pub struct ArcBytesSource {
    data: Arc<[u8]>,
    pos: usize,
}

impl ArcBytesSource {
    pub fn new(data: Arc<[u8]>) -> Self {
        Self { data, pos: 0 }
    }
}

impl Read for ArcBytesSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.data.len() {
            return Ok(0);
        }
        let n = (self.data.len() - self.pos).min(buf.len());
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl Seek for ArcBytesSource {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next = match style {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => self.data.len() as i128 + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if next < 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "negative seek"));
        }
        self.pos = (next as usize).min(self.data.len());
        Ok(self.pos as u64)
    }
}

impl MediaSource for ArcBytesSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.data.len() as u64)
    }
}

/// Seekable HTTP Range `MediaSource` reading bounded 2 MiB chunks via Tokio runtime handle.
/// Zero loopback HTTP proxy needed — Symphonia decodes directly from remote streams!
pub struct HttpRangeSource {
    handle: Handle,
    http: Client,
    url: String,
    headers: HashMap<String, String>,
    total_len: Option<u64>,
    pos: u64,
    buf_start: u64,
    buf: Bytes,
    cancel: Arc<AtomicBool>,
}

impl HttpRangeSource {
    pub fn new(
        handle: Handle,
        http: Client,
        url: String,
        headers: HashMap<String, String>,
        content_length: Option<u64>,
        cancel: Arc<AtomicBool>,
    ) -> Self {
        Self {
            handle,
            http,
            url,
            headers,
            total_len: content_length,
            pos: 0,
            buf_start: 0,
            buf: Bytes::new(),
            cancel,
        }
    }

    fn fill_at(&mut self, offset: u64) -> std::io::Result<()> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "decoder cancelled",
            ));
        }
        if let Some(len) = self.total_len {
            if offset >= len {
                self.buf = Bytes::new();
                self.buf_start = offset;
                return Ok(());
            }
        }
        let end = self
            .total_len
            .map(|len| (offset + HTTP_CHUNK_BYTES - 1).min(len - 1))
            .unwrap_or(offset + HTTP_CHUNK_BYTES - 1);

        let http = self.http.clone();
        let url = self.url.clone();
        let headers = self.headers.clone();
        let cancel = self.cancel.clone();

        let fetched = self.handle.block_on(async move {
            let wait_cancel = |flag: Arc<AtomicBool>| async move {
                loop {
                    if flag.load(Ordering::Acquire) {
                        return;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            };
            let mut last_err = None;
            for attempt in 0..2 {
                if cancel.load(Ordering::Acquire) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Interrupted,
                        "decoder cancelled",
                    ));
                }
                let mut req = http.get(&url).header("Range", format!("bytes={offset}-{end}"));
                for (k, v) in &headers {
                    req = req.header(k, v);
                }
                let send_res = tokio::select! {
                    biased;
                    _ = wait_cancel(cancel.clone()) => {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            "decoder cancelled",
                        ));
                    }
                    res = req.send() => res,
                };
                match send_res {
                    Ok(resp) => {
                        let status = resp.status().as_u16();
                        if matches!(status, 403 | 410) {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::PermissionDenied,
                                format!("HTTP {status}"),
                            ));
                        }
                        if status == 416 {
                            return Ok((Bytes::new(), None));
                        }
                        if !resp.status().is_success() {
                            last_err = Some(std::io::Error::other(format!("HTTP {status}")));
                            continue;
                        }
                        let total = resp
                            .headers()
                            .get("content-range")
                            .and_then(|v| v.to_str().ok())
                            .and_then(|s| s.split('/').nth(1))
                            .and_then(|s| s.parse::<u64>().ok())
                            .or_else(|| {
                                if status == 200 {
                                    resp.content_length()
                                } else {
                                    None
                                }
                            });
                        let bytes = tokio::select! {
                            biased;
                            _ = wait_cancel(cancel.clone()) => {
                                return Err(std::io::Error::new(
                                    std::io::ErrorKind::Interrupted,
                                    "decoder cancelled",
                                ));
                            }
                            b = resp.bytes() => b.map_err(|e| std::io::Error::other(e.to_string()))?,
                        };
                        return Ok((bytes, total));
                    }
                    Err(e) => {
                        last_err = Some(std::io::Error::other(e.to_string()));
                        if attempt == 0 {
                            tokio::select! {
                                biased;
                                _ = wait_cancel(cancel.clone()) => {
                                    return Err(std::io::Error::new(
                                        std::io::ErrorKind::Interrupted,
                                        "decoder cancelled",
                                    ));
                                }
                                _ = tokio::time::sleep(std::time::Duration::from_millis(200)) => {}
                            }
                        }
                    }
                }
            }
            Err(last_err.unwrap_or_else(|| std::io::Error::other("HTTP range fetch failed")))
        })?;

        if let Some(t) = fetched.1 {
            self.total_len = Some(t);
        }
        self.buf_start = offset;
        self.buf = fetched.0;
        Ok(())
    }
}

impl Read for HttpRangeSource {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let buf_end = self.buf_start + self.buf.len() as u64;
        if self.pos < self.buf_start || self.pos >= buf_end {
            self.fill_at(self.pos)?;
        }
        if self.buf.is_empty() {
            return Ok(0);
        }
        let rel = (self.pos - self.buf_start) as usize;
        if rel >= self.buf.len() {
            return Ok(0);
        }
        let n = (self.buf.len() - rel).min(out.len());
        out[..n].copy_from_slice(&self.buf[rel..rel + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for HttpRangeSource {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next = match style {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
            SeekFrom::End(d) => match self.total_len {
                Some(len) => len as i128 + d as i128,
                None => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Unsupported,
                        "unknown stream length",
                    ))
                }
            },
        };
        if next < 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "negative seek"));
        }
        self.pos = next as u64;
        Ok(self.pos)
    }
}

impl MediaSource for HttpRangeSource {
    fn is_seekable(&self) -> bool {
        self.total_len.is_some()
    }
    fn byte_len(&self) -> Option<u64> {
        self.total_len
    }
}

/// Zero-copy memory-mapped file `MediaSource` for local music & SSD-cached audio files.
/// Avoids redundant heap staging buffers; OS pages directly out of the file cache!
pub struct MmapFileSource {
    mmap: Mmap,
    pos: usize,
}

impl MmapFileSource {
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        if len == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "cannot mmap empty file",
            ));
        }
        let mmap = unsafe { Mmap::map(&file)? };
        Ok(Self { mmap, pos: 0 })
    }

    pub fn open_with_fallback(path: &Path) -> std::io::Result<Box<dyn MediaSource>> {
        let len = std::fs::metadata(path)?.len();
        if len == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "audio file is empty",
            ));
        }
        match Self::open(path) {
            Ok(m) => Ok(Box::new(m)),
            Err(_) => Ok(Box::new(File::open(path)?)),
        }
    }
}

impl Read for MmapFileSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.mmap.len() {
            return Ok(0);
        }
        let n = (self.mmap.len() - self.pos).min(buf.len());
        buf[..n].copy_from_slice(&self.mmap[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl Seek for MmapFileSource {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next = match style {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => self.mmap.len() as i128 + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if next < 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "negative seek"));
        }
        self.pos = (next as usize).min(self.mmap.len());
        Ok(self.pos as u64)
    }
}

impl MediaSource for MmapFileSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.mmap.len() as u64)
    }
}

/// Buffered file `MediaSource` (64 KiB `BufReader`) for local music & SSD-cached audio files.
/// Avoids mapping 30-80 MB FLAC files into `spotibai.exe`'s Working Set while preserving `<0.5 ms` seeks.
pub struct BufferedFileSource {
    reader: BufReader<File>,
    len: u64,
}

impl BufferedFileSource {
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        if len == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "audio file is empty",
            ));
        }
        Ok(Self {
            reader: BufReader::with_capacity(FILE_BUF_BYTES, file),
            len,
        })
    }
}

impl Read for BufferedFileSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.reader.read(buf)
    }
}

impl Seek for BufferedFileSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.reader.seek(pos)
    }
}

impl MediaSource for BufferedFileSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

/// Wrapper keeping a temporary HLS file alive for the lifetime of the decoder.
pub struct OwnedTempFileSource {
    reader: BufReader<File>,
    len: u64,
    _guard: Arc<spotibai_sources::AssembledHlsAsset>,
}

impl OwnedTempFileSource {
    pub fn open(path: &std::path::Path, guard: Arc<spotibai_sources::AssembledHlsAsset>) -> std::io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Self {
            reader: BufReader::with_capacity(FILE_BUF_BYTES, file),
            len,
            _guard: guard,
        })
    }
}

impl Read for OwnedTempFileSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.reader.read(buf)
    }
}

impl Seek for OwnedTempFileSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.reader.seek(pos)
    }
}

impl MediaSource for OwnedTempFileSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::Instant;

    #[test]
    fn buffered_file_source_cached_seek_sub_half_ms() {
        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        let data = vec![0x5Au8; 4 * 1024 * 1024];
        tmp.write_all(&data).unwrap();
        tmp.flush().unwrap();

        let mut src = BufferedFileSource::open(tmp.path()).unwrap();
        let mut buf = [0u8; 4096];
        let mut samples = Vec::with_capacity(40);
        for i in 0..40u64 {
            let off = ((i * 97_331) % (4 * 1024 * 1024 - 4096)) & !4095;
            let t0 = Instant::now();
            src.seek(SeekFrom::Start(off)).unwrap();
            let n = src.read(&mut buf).unwrap();
            assert_eq!(n, 4096);
            samples.push(t0.elapsed().as_micros());
        }
        samples.sort_unstable();
        let p50_us = samples[samples.len() / 2];
        assert!(p50_us < 500, "Expected < 500 us p50 cached seek, got {p50_us} us");
    }
}

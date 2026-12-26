use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use spotibai_audio::decoder::{spawn_decoder_async, DECK_RING_SAMPLES};
use spotibai_audio::source_reader::{BufferedFileSource, HttpRangeSource};

fn generate_test_wav(sample_rate: u32, frames: u32) -> Vec<u8> {
    let data_len = frames * 4;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..frames {
        let s = ((2.0 * std::f32::consts::PI * 440.0 * i as f32 / sample_rate as f32).sin() * 12000.0) as i16;
        wav.extend_from_slice(&s.to_le_bytes());
        wav.extend_from_slice(&s.to_le_bytes());
    }
    wav
}

async fn spawn_range_wav_server(wav: Arc<Vec<u8>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { break };
            let data = wav.clone();
            tokio::spawn(async move {
                let mut req_buf = vec![0u8; 4096];
                let n = match sock.read(&mut req_buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let total = data.len();
                let mut start = 0usize;
                let mut end = total - 1;
                let mut is_range = false;
                for line in req.lines() {
                    if let Some(rest) = line.strip_prefix("Range: bytes=").or_else(|| line.strip_prefix("range: bytes=")) {
                        is_range = true;
                        let mut parts = rest.trim().split('-');
                        if let Some(s) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            start = s.min(total - 1);
                        }
                        if let Some(e) = parts.next().and_then(|v| v.parse::<usize>().ok()) {
                            end = e.min(total - 1);
                        }
                    }
                }
                let body = &data[start..=end];
                let header = if is_range {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    )
                };
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(body).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    format!("http://127.0.0.1:{}/track.wav", addr.port())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_range_source_probing_inside_tokio_runtime_does_not_panic() {
    let wav = Arc::new(generate_test_wav(48_000, 9_600)); // 200 ms stereo 48 kHz
    let total_len = wav.len() as u64;
    let url = spawn_range_wav_server(wav).await;
    let handle = tokio::runtime::Handle::current();
    let http = reqwest::Client::new();

    for start_pos_ms in [0u64, 25u64] {
        let cancel = Arc::new(AtomicBool::new(false));
        let src = Box::new(HttpRangeSource::new(
            handle.clone(),
            http.clone(),
            url.clone(),
            HashMap::new(),
            Some(total_len),
            cancel.clone(),
        ));
        let (prod, mut cons) = rtrb::RingBuffer::<f32>::new(DECK_RING_SAMPLES);
        let (mut dec, info) = spawn_decoder_async(
            src,
            Some("audio/wav".into()),
            Some("wav".into()),
            start_pos_ms,
            prod,
            cancel,
        )
        .await
        .expect("spawn_decoder_async with HttpRangeSource must succeed inside Tokio runtime");

        assert_eq!(info.sample_rate, 48_000);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_ms, 200);

        tokio::time::sleep(Duration::from_millis(60)).await;
        let mut out = vec![0.0f32; 2048];
        let (slice, _) = cons.pop_partial_slice(&mut out);
        assert!(!slice.is_empty(), "expected decoded PCM samples");
        assert!(slice.iter().any(|s| s.abs() > 0.05));
        dec.cancel_async().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_range_source_aborts_promptly_when_cancelled() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((_sock, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
    let url = format!("http://127.0.0.1:{}/slow.wav", addr.port());
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_clone = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        cancel_clone.store(true, Ordering::Release);
    });

    let src = Box::new(HttpRangeSource::new(
        tokio::runtime::Handle::current(),
        reqwest::Client::new(),
        url,
        HashMap::new(),
        Some(1024 * 1024),
        cancel.clone(),
    ));
    let (prod, _cons) = rtrb::RingBuffer::<f32>::new(DECK_RING_SAMPLES);
    let t0 = std::time::Instant::now();
    let res = spawn_decoder_async(
        src,
        Some("audio/wav".into()),
        Some("wav".into()),
        0,
        prod,
        cancel,
    )
    .await;
    assert!(res.is_err());
    assert!(t0.elapsed() < Duration::from_secs(2), "cancel took too long: {:?}", t0.elapsed());
}

#[test]
fn buffered_file_source_rejects_zero_byte_file() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let err = BufferedFileSource::open(tmp.path());
    assert!(err.is_err());
}

#[cfg(feature = "mimalloc-alloc")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[cfg(feature = "dhat-heap")]
#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

use std::time::Instant;
use spotibai_core::{build_theme_from_palette, extract_palette_from_rgba, SearchSource, Track};
use spotibai_db::{Database, PlaylistsRepo};
use spotibai_platform_win::{current_process_metrics, trim_current_working_set};

fn make_track(i: usize) -> Track {
    Track {
        queue_item_id: None,
        encoded: String::new(),
        identifier: format!("yt:trk{i:08}"),
        title: format!("Benchmark Track Title #{i}"),
        author: format!("Artist Group {}", i % 40),
        duration_ms: 180_000.0 + (i as f64) * 100.0,
        is_stream: false,
        is_seekable: true,
        uri: Some(format!("https://music.youtube.com/watch?v=trk{i:08}")),
        artwork_url: None,
        source: SearchSource::Ytmusic,
        local_path: None,
        isrc: None,
        album: Some(format!("Album {}", i % 25)),
        artist_browse_id: None,
        requester: None,
        replay_gain_db: None,
        loudness_db: Some(-14.2),
    }
}

fn main() {
    #[cfg(feature = "dhat-heap")]
    let _profiler = dhat::Profiler::new_heap();

    let alloc_name = if cfg!(feature = "mimalloc-alloc") {
        "mimalloc"
    } else if cfg!(feature = "dhat-heap") {
        "dhat"
    } else {
        "windows-system"
    };

    let t0 = Instant::now();
    let m_start = current_process_metrics();

    // 1. 500-track playlist import into SQLite
    let db = Database::open_in_memory("C:\\Music").unwrap();
    let pl_repo = PlaylistsRepo::new(db);
    let pl = pl_repo.create("Burst Import 500", None, None, None).unwrap();
    let batch: Vec<Track> = (0..500).map(make_track).collect();
    pl_repo.add_tracks(&pl.id, &batch).unwrap();

    // 2. 2,000-track metadata vec burst allocation & drop
    {
        let mut scan: Vec<Track> = (0..2000).map(make_track).collect();
        scan.sort_by(|a, b| a.author.cmp(&b.author));
        assert_eq!(scan.len(), 2000);
    }

    // 3. 100 k-means 64x64 palette extractions
    let mut rgba = vec![255u8; 64 * 64 * 4];
    for i in 0..100u8 {
        for p in rgba.chunks_exact_mut(4) {
            p[0] = p[0].wrapping_add(i.wrapping_mul(3));
            p[1] = p[1].wrapping_add(i.wrapping_mul(5));
        }
        let raw = extract_palette_from_rgba(&rgba, 64, 64);
        let _ = build_theme_from_palette(raw, Some(i % 2 == 0));
    }

    let m_peak = current_process_metrics();
    drop(batch);
    drop(rgba);
    trim_current_working_set();
    let m_after = current_process_metrics();
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    println!(
        "allocator={alloc_name} elapsed_ms={elapsed_ms:.2} start_priv_mb={:.2} peak_priv_mb={:.2} after_priv_mb={:.2} handles={}",
        m_start.private_usage_bytes as f64 / (1024.0 * 1024.0),
        m_peak.private_usage_bytes as f64 / (1024.0 * 1024.0),
        m_after.private_usage_bytes as f64 / (1024.0 * 1024.0),
        m_after.handle_count,
    );
}

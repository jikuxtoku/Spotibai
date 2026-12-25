pub mod artist_profile;
pub mod diagnostics;
pub mod discovery;
pub mod error;
pub mod hls_assembler;
pub mod http;
pub mod job_object;
pub mod lan_remote;
pub mod local_music;
pub mod lyrics;
pub mod media_cache;
pub mod soundcloud;
pub mod source_service;
pub mod spotify;
pub mod types;
pub mod youtube;
pub mod yt_dlp;

pub use artist_profile::ArtistProfileService;
pub use diagnostics::DiagnosticsService;
pub use discovery::DiscoveryService;
pub use error::{SourceError, SourceResult};
pub use hls_assembler::{AssembledHlsAsset, HlsAssembler};
pub use job_object::KillOnCloseJob;
pub use lan_remote::LanRemoteService;
pub use local_music::LocalMusicService;
pub use lyrics::{parse_lrc, LyricsService};
pub use media_cache::MediaCacheService;
pub use soundcloud::SoundCloudProvider;
pub use source_service::SourceService;
pub use spotify::{score_mirror_candidate, SpotifyProvider};
pub use types::{compute_safe_stream_expiry, AudioPrefer, ResolvedAudioStream};
pub use youtube::YoutubeProvider;
pub use yt_dlp::YtDlpManager;

#[cfg(test)]
mod tests {
    use super::*;
    use spotibai_core::{SearchSource, Track};

    fn make_track(id: &str, title: &str, author: &str, dur_ms: f64, source: SearchSource) -> Track {
        Track {
            queue_item_id: None,
            encoded: id.into(),
            identifier: id.into(),
            title: title.into(),
            author: author.into(),
            duration_ms: dur_ms,
            is_stream: false,
            is_seekable: true,
            uri: None,
            artwork_url: None,
            source,
            isrc: None,
            album: None,
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        }
    }

    #[test]
    fn safe_stream_expiry_uses_15m_buffer() {
        let now = 1_700_000_000_000i64;
        let exp_sec = 1_700_003_600i64; // +1 hour
        let url = format!("https://rr1.googlevideo.com/videoplayback?expire={exp_sec}&itag=251");
        let got = compute_safe_stream_expiry(&url, now);
        assert_eq!(got, exp_sec * 1000 - 15 * 60 * 1000);
        // Missing expire falls back to +25m
        assert_eq!(compute_safe_stream_expiry("https://example.com/a.webm", now), now + 25 * 60 * 1000);
    }

    #[test]
    fn spotify_mirror_scoring_prefers_exact_official_and_penalizes_live_cover() {
        let sp = make_track("sp:1", "Midnight City", "M83", 243_000.0, SearchSource::Spotify);
        let official = make_track("yt:aaaaaaaaaaa", "Midnight City", "M83 - Topic", 243_500.0, SearchSource::Ytmusic);
        let live_cover = make_track("yt:bbbbbbbbbbb", "Midnight City (Live Cover)", "Random", 260_000.0, SearchSource::Youtube);
        assert!(score_mirror_candidate(&sp, &official, 0) > score_mirror_candidate(&sp, &live_cover, 0) + 50.0);
    }

    #[test]
    fn lrc_parser_handles_multi_timestamps() {
        let lines = parse_lrc("[00:10.50][01:02.125]Hello World\n[00:05.00]Intro");
        assert_eq!(lines.len(), 3);
        assert!((lines[0].time_ms - 5_000.0).abs() < 1.0);
        assert!((lines[1].time_ms - 10_500.0).abs() < 1.0);
        assert!((lines[2].time_ms - 62_125.0).abs() < 1.0);
    }

    #[test]
    fn media_cache_lru_and_hot_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCacheService::new(reqwest::Client::new(), tmp.path().to_path_buf(), Some(1));
        cache.set_hot_cap_bytes(1024);
        cache.put_hot("k1".into(), vec![1u8; 600].into(), "audio/webm".into(), Some("opus".into()));
        cache.put_hot("k2".into(), vec![2u8; 600].into(), "audio/webm".into(), Some("opus".into()));
        assert!(cache.get_hot("k1").is_none());
        assert!(cache.get_hot("k2").is_some());
        cache.put_audio_buffer("k1", &[0u8; 512], "webm", "audio/webm", Some("opus"), None).unwrap();
        assert!(cache.get_disk_audio("k1").is_some());
    }

    #[test]
    fn prefetch_and_cache_bg_never_panic_outside_tokio() {
        let tmp = tempfile::tempdir().unwrap();
        let db = spotibai_db::Database::open_in_memory(&tmp.path().to_string_lossy()).unwrap();
        let sources = SourceService::new(
            db,
            tmp.path().to_path_buf(),
            tmp.path().to_path_buf(),
            None,
            Some(1),
        );
        let track = make_track("yt:dQw4w9WgXcQ", "Test", "Artist", 180_000.0, SearchSource::Ytmusic);
        assert_eq!(sources.prefetch_tracks(vec![track.clone()]), 0);
        let stream = ResolvedAudioStream {
            url: "https://example.com/audio.webm".into(),
            mime_type: "audio/webm".into(),
            codec: "opus".into(),
            itag: Some(251),
            bitrate_kbps: Some(128.0),
            sample_rate: Some(48_000),
            content_length: Some(1024),
            loudness_db: None,
            headers: std::collections::HashMap::new(),
            expires_at_ms: i64::MAX,
            is_hls: false,
            is_direct_file: false,
            capped_at_1mib: false,
            provider: "test".into(),
        };
        sources.media_cache.cache_audio_in_background("k_bg".into(), stream, Some(track));
    }
}

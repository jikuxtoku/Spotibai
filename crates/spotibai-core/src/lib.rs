pub mod canonical_id;
pub mod dsp_math;
pub mod efficiency;
pub mod eq_presets;
pub mod listening_tracker;
pub mod palette;
pub mod sanitize;
pub mod state_machine;
pub mod types;

pub use canonical_id::*;
pub use dsp_math::*;
pub use efficiency::*;
pub use eq_presets::*;
pub use listening_tracker::*;
pub use palette::*;
pub use sanitize::*;
pub use state_machine::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_track_ids_roundtrip_and_legacy_yt() {
        assert!(is_legacy_bare_youtube_id("dQw4w9WgXcQ"));
        assert!(!is_legacy_bare_youtube_id("yt:dQw4w9WgXcQ"));
        assert_eq!(to_canonical_track_id(SearchSource::Ytmusic, "dQw4w9WgXcQ"), "yt:dQw4w9WgXcQ");
        assert_eq!(to_canonical_track_id(SearchSource::Youtube, "yt:dQw4w9WgXcQ"), "yt:dQw4w9WgXcQ");
        assert_eq!(to_canonical_track_id(SearchSource::Soundcloud, "123456"), "sc:123456");
        assert!(is_same_track_id("dQw4w9WgXcQ", "yt:dQw4w9WgXcQ"));
        assert!(is_same_track_id("local:C:/Music/A.flac", "c:/music/a.flac"));
        let eq = get_equivalent_track_ids("yt:dQw4w9WgXcQ");
        assert!(eq.contains(&"yt:dQw4w9WgXcQ".to_string()));
        assert!(eq.contains(&"dQw4w9WgXcQ".to_string()));
    }

    #[test]
    fn eq_presets_and_dsp_math_parity() {
        assert_eq!(BUILTIN_EQ_PRESETS.len(), 16);
        assert_eq!(resolve_eq_preset_alias("bass"), "bass-boost");
        assert_eq!(resolve_eq_preset_alias("treble"), "treble-detail");
        assert_eq!(resolve_eq_preset_alias("vocal"), "vocal-clarity");
        assert!((db_to_normalized_gain(6.0) - 0.5).abs() < 1e-4);
        assert!((db_to_normalized_gain(-6.0) - (-0.25)).abs() < 1e-4);
        assert!((band_gain_to_db(0.5) - 6.0).abs() < 1e-4);
        assert!((band_gain_to_db(-0.25) - (-6.0)).abs() < 1e-4);

        for i in 0..=10 {
            let (out_g, in_g) = compute_equal_power_gains(i as f32 / 10.0);
            assert!((out_g * out_g + in_g * in_g - 1.0).abs() < 1e-5);
        }

        assert_eq!(volume_to_perceptual_gain(0.0), 0.0);
        assert!((volume_to_perceptual_gain(50.0) - 0.25).abs() < 1e-5);
        assert!((volume_to_perceptual_gain(100.0) - 1.0).abs() < 1e-5);
        assert!((volume_to_perceptual_gain(150.0) - 1.585).abs() < 1e-4);

        let loud = compute_loudness_gain(Some(-4.0), true, LoudnessMode::Normal);
        assert!((loud.gain_db - 4.0).abs() < 1e-4);
        let clamped = compute_loudness_gain(Some(-30.0), true, LoudnessMode::Loud);
        assert!((clamped.gain_db - 6.0).abs() < 1e-4);

        let ir = generate_room_impulse_response(48000, 2.1, 2.6);
        assert_eq!(ir.length, 100_800);
        assert_eq!(ir.left[0], 0.0);
        assert!(ir.left[2000].abs() > 0.0 || ir.right[2000].abs() > 0.0);
    }

    #[test]
    fn sanitizers_strip_emojis_and_clutter() {
        assert_eq!(sanitize_artist_name("Artist Name - Topic"), "Artist Name");
        assert_eq!(sanitize_artist_name("ArtistVEVO"), "Artist");
        assert_eq!(
            sanitize_track_title("Artist - Song (Official Music Video) 🔥", Some("Artist - Topic")),
            "Song"
        );
        assert_eq!(
            sanitize_daily_mix_subtitle("", Some(&["A - Topic".into(), "B VEVO".into(), "C".into(), "D".into()])),
            "Featuring A, B, C and more"
        );
    }

    #[test]
    fn state_machine_and_listening_tracker_50_percent_rule() {
        let track = Track {
            queue_item_id: None,
            encoded: "enc".into(),
            identifier: "yt:dQw4w9WgXcQ".into(),
            title: "Song".into(),
            author: "Artist".into(),
            duration_ms: 100_000.0,
            is_stream: false,
            is_seekable: true,
            uri: None,
            artwork_url: None,
            source: SearchSource::Youtube,
            isrc: None,
            album: None,
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        };
        let mut s = PlayerMachineState::default();
        s = transition_player_machine(&s, PlayerMachineEvent::LoadTrack { track: track.clone(), session_id: 1 });
        s = transition_player_machine(&s, PlayerMachineEvent::Playing { session_id: 1 });
        // Stale session ignored
        let s_stale = transition_player_machine(&s, PlayerMachineEvent::Ended { session_id: 0 });
        assert_eq!(s_stale.status, PlaybackStatus::Playing);

        let mut tracker = ListeningTracker::new();
        assert!(tracker.start_session_at(track, &s, 1000).is_none());
        tracker.on_seek_at(26_000);
        assert!(!tracker.counted_play());
        let commit = tracker.flush_at(true, 51_500).unwrap();
        assert!(commit.counted_play);
        assert!((commit.total_listened_ms - 50_500.0).abs() < 1.0);
    }

    #[test]
    fn efficiency_matrix_and_wcag_palette() {
        let on_st = compute_efficiency_state(ComputeEfficiencyInput {
            mode: EfficiencyMode::On,
            on_battery: false,
            power_saver: false,
            fullscreen_game: false,
            window_focused: true,
            window_visible: true,
        });
        assert!(on_st.active);
        assert_eq!(on_st.reason, EfficiencyReason::Manual);

        let fs_st = compute_efficiency_state(ComputeEfficiencyInput {
            mode: EfficiencyMode::Auto,
            on_battery: false,
            power_saver: false,
            fullscreen_game: true,
            window_focused: true,
            window_visible: true,
        });
        assert!(fs_st.active);
        assert_eq!(fs_st.reason, EfficiencyReason::FullscreenGame);

        let rgba = vec![56, 189, 248, 255].repeat(64);
        let raw = extract_palette_from_rgba(&rgba, 8, 8);
        let theme = build_theme_from_palette(raw, Some(true));
        assert!(theme.contrast_ratio >= 7.0);
    }

    #[test]
    fn track_deserializes_playlist_track_extra_fields_and_defaults() {
        let raw = serde_json::json!({
            "entryId": "pl-entry-123",
            "position": 4,
            "addedAt": "2026-12-26T00:00:00Z",
            "identifier": "yt:dQw4w9WgXcQ",
            "title": "Never Gonna Give You Up",
            "author": "Rick Astley",
            "source": "ytmusic"
        });
        let track: Track = serde_json::from_value(raw).expect("PlaylistTrack JSON must deserialize into Track");
        assert_eq!(track.identifier, "yt:dQw4w9WgXcQ");
        assert_eq!(track.encoded, "");
        assert_eq!(track.duration_ms, 0.0);
        assert_eq!(track.uri, None);
        assert_eq!(track.artwork_url, None);
    }
}

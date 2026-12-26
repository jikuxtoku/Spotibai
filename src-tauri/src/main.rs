#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "mimalloc-alloc")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[cfg(feature = "dhat-heap")]
#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

mod commands;
mod image_baker;
mod prefs;
mod protocol;
mod state;
mod tray;
mod windows;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use parking_lot::{Mutex, RwLock};
use tauri::{Emitter, Manager};
use tracing::info;
use spotibai_audio::PlaybackCoordinator;
use spotibai_core::{
    EfficiencyRuntimeState, EngineStartupChecks, EngineStartupStage, EngineStartupStatus,
};
use spotibai_db::{Database, ProfileRepo};
use spotibai_platform_win::{
    evaluate_efficiency, AppPaths, DiscordPlaybackSnapshot, DiscordRpcConfig,
    DiscordRpcController, HotkeyManager, SmtcController,
};
use spotibai_sources::SourceService;
use crate::prefs::PrefsStore;
use crate::state::AppState;
use crate::tray::{build_tray, TrayController};
use crate::windows::{create_main_window, create_splash_window};

fn main() {
    #[cfg(feature = "dhat-heap")]
    let _profiler = dhat::Profiler::new_heap();

    let boot_start = Instant::now();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // Right-size Tokio worker threads: clamp(cores / 2, 2, 4)
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let worker_threads = (cores / 2).clamp(2, 4);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads)
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime");
    let runtime_handle = rt.handle().clone();
    tauri::async_runtime::set(runtime_handle.clone());

    let default_appdata_dir = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("Spotibai");
    let default_music_dir = std::env::var_os("USERPROFILE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("Music");
    let paths = AppPaths::resolve(default_appdata_dir, default_music_dir);
    paths.ensure_dirs();
    let crash_log_path = paths.data_dir.join("spotibai-crash.log");
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let ts = chrono::Utc::now().to_rfc3339();
        let thread_name = std::thread::current()
            .name()
            .unwrap_or("unnamed")
            .to_string();
        let bt = std::backtrace::Backtrace::force_capture();
        let entry = format!(
            "=== PANIC {ts} [thread={thread_name}] ===\n{info}\n{bt}\n\n"
        );
        eprint!("{entry}");
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&crash_log_path)
        {
            use std::io::Write;
            let _ = f.write_all(entry.as_bytes());
        }
        prev_hook(info);
    }));
    info!(
        "Spotibai v{} (Rust/Tauri v2) booting | portable={} | workers={} | data={}",
        env!("CARGO_PKG_VERSION"),
        paths.is_portable,
        worker_threads,
        paths.data_dir.display()
    );

    let (db, mig_res) = Database::open(&paths.db_path, &paths.default_music_dir.to_string_lossy())
        .expect("Failed to open SQLite database");
    let _ = db.enable_mmap(8 * 1024 * 1024);
    info!("SQLite ready (migrations applied: {:?})", mig_res.applied_versions);

    let profile_repo = ProfileRepo::new(db.clone());
    let prefs = PrefsStore::load(paths.clone(), profile_repo);
    let initial_prefs = prefs.get_merged();

    let resources_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(std::path::PathBuf::from));
    let sources = SourceService::new(
        db.clone(),
        paths.data_dir.clone(),
        paths.default_music_dir.clone(),
        resources_dir,
        initial_prefs.max_cache_size_gb,
    );
    sources.set_runtime_handle(runtime_handle.clone());
    let audio = PlaybackCoordinator::new(runtime_handle.clone(), db.clone(), sources.clone());
    audio.set_crossfade(
        initial_prefs.crossfade_enabled,
        initial_prefs.crossfade_duration_sec as f32,
    );
    audio.set_loudness_config(initial_prefs.loudness_normalization, initial_prefs.loudness_mode);
    audio.set_speed_fx(initial_prefs.speed_fx.clone());
    audio.set_pause_on_device_change(initial_prefs.pause_on_device_change);
    audio.set_autoplay(initial_prefs.autoplay_enabled);

    let smtc = SmtcController::new();
    let discord_rpc = DiscordRpcController::new(
        runtime_handle.clone(),
        DiscordRpcConfig::from_prefs(&initial_prefs),
    );
    let hotkeys = HotkeyManager::new();
    let initial_eff: EfficiencyRuntimeState =
        evaluate_efficiency(initial_prefs.efficiency_mode, true, true);

    let boot_ms = boot_start.elapsed().as_millis() as u64;
    let initial_status = EngineStartupStatus {
        stage: EngineStartupStage::Ready,
        message: "Ready".into(),
        progress: 100.0,
        reason: None,
        code: None,
        bridge_url: Some("http://spotibai.localhost".into()),
        proxy_port: None,
        startup_ms: Some(boot_ms),
        checks: Some(EngineStartupChecks {
            db_ready: true,
            innertube_ready: true,
            yt_dlp_ready: sources.yt_dlp.resolve_binary(false).is_some(),
            proxy_ready: true,
        }),
        audio_engine: Some(sources.engine_status()),
    };

    let state = AppState {
        paths,
        db,
        sources,
        audio,
        prefs,
        smtc,
        discord_rpc,
        hotkeys,
        tray: Arc::new(TrayController::default()),
        runtime_handle: runtime_handle.clone(),
        engine_status: Arc::new(RwLock::new(initial_status)),
        efficiency_state: Arc::new(RwLock::new(initial_eff)),
        mini_state: Arc::new(Mutex::new(None)),
        telemetry_channel: Arc::new(Mutex::new(None)),
        is_mini_mode: Arc::new(AtomicBool::new(false)),
        window_visible: Arc::new(AtomicBool::new(true)),
        window_focused: Arc::new(AtomicBool::new(true)),
        is_quitting: Arc::new(AtomicBool::new(false)),
        main_suspended: Arc::new(AtomicBool::new(false)),
        mini_suspended: Arc::new(AtomicBool::new(false)),
        main_suspend_confirmed: Arc::new(AtomicBool::new(false)),
        main_reconcile_dirty: Arc::new(AtomicBool::new(false)),
        occluded_suspend: Arc::new(AtomicBool::new(false)),
        memory_tier: Arc::new(std::sync::atomic::AtomicU8::new(crate::windows::MEMORY_TIER_NORMAL)),
        main_ready_revealed: Arc::new(AtomicBool::new(false)),
        last_material_key: Arc::new(Mutex::new(String::new())),
        suspend_epoch: Arc::new(AtomicU64::new(0)),
        occlusion_epoch: Arc::new(AtomicU64::new(0)),
        material_epoch: Arc::new(AtomicU64::new(0)),
        focus_epoch: Arc::new(AtomicU64::new(0)),
        splash_shown_at: Arc::new(Mutex::new(None)),
        mini_ready_shown: Arc::new(AtomicBool::new(false)),
        remote_art_inflight: Arc::new(Mutex::new(std::collections::HashMap::new())),
        remote_art_writes: Arc::new(AtomicU64::new(0)),
    };

    let state_for_protocol = state.clone();
    let state_for_setup = state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(st) = app.try_state::<AppState>() {
                crate::commands::window::restore_main_window(app, &st);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .manage(state)
        .register_asynchronous_uri_scheme_protocol("spotibai", move |_ctx, req, responder| {
            let st = state_for_protocol.clone();
            let uri = req.uri().clone();
            let rt_handle = st.runtime_handle.clone();
            rt_handle.spawn(async move {
                let resp = crate::protocol::handle_protocol_request_async(st, uri).await;
                responder.respond(resp);
            });
        })
        .invoke_handler(tauri::generate_handler![
            // Window / Splash / Mini / Efficiency / Tray
            commands::window::window_minimize,
            commands::window::window_toggle_maximize,
            commands::window::window_close,
            commands::window::window_is_maximized,
            commands::window::window_set_mini_mode,
            commands::window::window_is_mini_mode,
            commands::window::theme_set_native,
            commands::window::splash_set_expanded,
            commands::window::splash_abort,
            commands::window::splash_open_offline,
            commands::window::mini_push_state,
            commands::window::mini_get_state,
            commands::window::mini_send_command,
            commands::window::efficiency_get_state,
            commands::window::efficiency_set_mode,
            commands::window::tray_update_state,
            commands::window::app_reveal_main,
            commands::window::app_surface_ready,
            // Prefs / Backgrounds / Backend
            commands::prefs::prefs_get,
            commands::prefs::prefs_set,
            commands::prefs::backgrounds_pick_and_import,
            commands::prefs::backgrounds_read_data_url,
            commands::prefs::backgrounds_save_baked,
            commands::prefs::backgrounds_read_baked_data_url,
            commands::prefs::backgrounds_bake_native,
            commands::prefs::backgrounds_clear,
            commands::prefs::backend_get_status,
            commands::prefs::backend_restart,
            commands::prefs::backend_get_logs,
            // Profiles
            commands::profiles::profiles_list,
            commands::profiles::profiles_pick_avatar,
            commands::profiles::profiles_create,
            commands::profiles::profiles_update,
            commands::profiles::profiles_delete,
            commands::profiles::profiles_switch,
            // Health / Settings / Player / Queue
            commands::player::health_get,
            commands::player::settings_get,
            commands::player::settings_patch,
            commands::player::player_get,
            commands::player::player_toggle,
            commands::player::player_pause,
            commands::player::player_resume,
            commands::player::player_replay,
            commands::player::player_stop,
            commands::player::player_previous,
            commands::player::player_skip,
            commands::player::player_seek,
            commands::player::player_volume,
            commands::player::player_loop,
            commands::player::player_shuffle,
            commands::player::player_autoplay,
            commands::player::player_sync,
            commands::player::player_eq,
            commands::player::player_eq_presets_get,
            commands::player::player_eq_presets_create,
            commands::player::player_eq_presets_delete,
            commands::player::player_filter,
            commands::player::player_timescale,
            commands::player::queue_get,
            commands::player::queue_play,
            commands::player::queue_jump,
            commands::player::queue_move,
            commands::player::queue_remove_item,
            commands::player::queue_clear,
            // Library / Discovery / Lyrics / Search History / Session
            commands::library::history_get,
            commands::library::history_record,
            commands::library::history_commit,
            commands::library::history_clear,
            commands::library::stats_get,
            commands::library::favorites_get,
            commands::library::favorites_toggle,
            commands::library::playlists_get,
            commands::library::playlists_create,
            commands::library::playlists_get_by_id,
            commands::library::playlists_update,
            commands::library::playlists_delete,
            commands::library::playlists_add_tracks,
            commands::library::playlists_reorder_tracks,
            commands::library::playlists_remove_track,
            commands::library::playlists_play,
            commands::library::playlists_import,
            commands::library::lyrics_get,
            commands::library::discovery_home,
            commands::library::discovery_daily_mix_refresh,
            commands::library::discovery_daily_mix_play,
            commands::library::discovery_related,
            commands::library::discovery_dismiss,
            commands::library::artist_get_profile,
            commands::library::search_history_get,
            commands::library::search_history_record,
            commands::library::search_history_clear,
            commands::library::session_get,
            commands::library::session_save,
            // Sources / Search / Local / Cache / Diagnostics / Remote
            commands::sources::sources_get_status,
            commands::sources::sources_check_ytdlp_update,
            commands::sources::sources_update_ytdlp,
            commands::sources::sources_get_spotify_status,
            commands::sources::sources_save_spotify_credentials,
            commands::sources::sources_clear_spotify_credentials,
            commands::sources::search_tracks,
            commands::sources::search_instant,
            commands::sources::sources_resolve_url,
            commands::sources::audio_prefetch,
            commands::sources::audio_get_meta,
            commands::sources::local_get_files,
            commands::sources::local_rescan_files,
            commands::sources::cache_get_stats,
            commands::sources::cache_get_tracks,
            commands::sources::cache_patch_config,
            commands::sources::cache_clear,
            commands::sources::diagnostics_get,
            commands::sources::diagnostics_client_event,
            commands::sources::diagnostics_set_subscribed,
            commands::sources::remote_get_status,
            commands::sources::remote_toggle,
            commands::sources::remote_regenerate,
            // Native WASAPI Audio / SMTC / Palette
            commands::audio::audio_load_and_play,
            commands::audio::audio_prebuffer_next,
            commands::audio::audio_pause,
            commands::audio::audio_resume,
            commands::audio::audio_stop,
            commands::audio::audio_seek,
            commands::audio::audio_set_volume,
            commands::audio::audio_set_eq_bands,
            commands::audio::audio_set_filter_presets,
            commands::audio::audio_set_speed_fx,
            commands::audio::audio_set_crossfade,
            commands::audio::audio_set_loudness,
            commands::audio::audio_set_output_device,
            commands::audio::audio_list_output_devices,
            commands::audio::audio_get_telemetry,
            commands::audio::audio_subscribe_telemetry,
            commands::audio::smtc_sync,
            commands::audio::smtc_clear,
            commands::audio::image_extract_palette,
            commands::audio::image_extract_pastel_theme,
            // Misc
            commands::misc::hotkeys_register,
            commands::misc::pick_music_folder,
            commands::misc::get_default_music_dir,
            commands::misc::open_external,
            commands::misc::open_cache_folder,
            commands::misc::fetch_image_data_url,
            commands::misc::process_get_metrics,
            commands::misc::discord_rpc_get_status,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let st = state_for_setup.clone();

            // Create Main hidden first + Splash immediately alongside it (shared WebView2 environment)
            let main_win = create_main_window(&handle, &st)?;
            let _ = create_splash_window(&handle, &st)?;

            // Attach native Win32 SMTC to main window HWND
            #[cfg(windows)]
            if let Ok(hwnd) = main_win.hwnd() {
                st.smtc.attach_window(hwnd.0 as isize);
            }

            // Wire native audio callbacks -> Tauri events (suppressed while WebView2 is suspended)
            let h_audio = handle.clone();
            let st_audio_ev = st.clone();
            st.audio.set_event_callback(Arc::new(move |ev| {
                st_audio_ev.emit_to_main_if_awake(&h_audio, "audio:event", &ev);
            }));
            let h_dev = handle.clone();
            let st_dev_ev = st.clone();
            st.audio.set_device_change_callback(Arc::new(move |devs| {
                st_dev_ev.emit_to_main_if_awake(&h_dev, "audio:devices-changed", &devs);
            }));
            let h_rec = handle.clone();
            let st_rec_ev = st.clone();
            st.audio.set_reconcile_callback(Arc::new(move |player, queue| {
                st_rec_ev.emit_to_main_if_awake(
                    &h_rec,
                    "audio:background-reconcile",
                    serde_json::json!({ "player": player, "queue": queue }),
                );
            }));

            // Wire Discord Rich Presence status events + direct Rust playback hook
            // (keeps Discord & suspended Windows SMTC synced even while WebView2 is TrySuspend()ed)
            let h_discord = handle.clone();
            let st_discord = st.clone();
            st.discord_rpc.set_status_callback(Arc::new(move |status| {
                st_discord.emit_to_main_if_awake(&h_discord, "discord-rpc:status", status);
            }));
            let st_pb_hook = st.clone();
            st.audio.set_state_change_callback(Arc::new(move |player, speed| {
                st_pb_hook
                    .discord_rpc
                    .update_playback(DiscordPlaybackSnapshot::from_player_state(&player, speed));
                if st_pb_hook.main_suspended.load(Ordering::Acquire) {
                    if let Some(ref track) = player.current_track {
                        let status_str = match player.status {
                            spotibai_core::PlaybackStatus::Playing => "playing",
                            spotibai_core::PlaybackStatus::Paused => "paused",
                            spotibai_core::PlaybackStatus::Loading
                            | spotibai_core::PlaybackStatus::Buffering => "buffering",
                            _ => "stopped",
                        };
                        let clean_title = spotibai_core::sanitize_track_title(
                            &track.title,
                            Some(&track.author),
                        );
                        let clean_artist = spotibai_core::sanitize_artist_name(&track.author);
                        st_pb_hook.smtc.sync(
                            Some(&clean_title),
                            Some(&clean_artist),
                            track.album.as_deref(),
                            status_str,
                            player.position_ms,
                            player.duration_ms,
                        );
                    } else {
                        st_pb_hook.smtc.clear();
                    }
                }
            }));

            // Wire SMTC -> handle directly in Rust when suspended so media keys never wake WebView2
            let h_smtc = handle.clone();
            let st_smtc = st.clone();
            st.smtc.set_action_callback(Arc::new(move |action, seek_ms| {
                if action == "seekto" {
                    if let Some(ms) = seek_ms {
                        st_smtc.audio.seek(ms);
                        st_smtc.emit_to_main_if_awake(&h_smtc, "smtc:seek", ms);
                    }
                } else if st_smtc.main_suspended.load(Ordering::Acquire) {
                    let st_bg = st_smtc.clone();
                    match action {
                        "play" | "resume" => {
                            let _ = st_bg.audio.resume();
                        }
                        "pause" | "stop" => {
                            st_bg.audio.pause();
                        }
                        "toggle" | "playpause" => {
                            let (p, _) = st_bg.audio.snapshot_state();
                            if p.playing && !p.paused {
                                st_bg.audio.pause();
                            } else {
                                let _ = st_bg.audio.resume();
                            }
                        }
                        "next" => {
                            st_bg.runtime_handle.spawn(async move {
                                st_bg.audio.skip_in_background().await;
                            });
                        }
                        "previous" => {
                            st_bg.runtime_handle.spawn(async move {
                                st_bg.audio.previous_in_background().await;
                            });
                        }
                        _ => {
                            st_smtc.emit_to_main_if_awake(&h_smtc, "hotkey:action", action);
                        }
                    }
                } else {
                    st_smtc.emit_to_main_if_awake(&h_smtc, "hotkey:action", action);
                }
            }));

            // Wire Global Hotkeys -> handle directly in Rust when suspended
            let h_hk = handle.clone();
            let st_hk = st.clone();
            st.hotkeys.set_callback(Arc::new(move |action| {
                if action == "toggle-mini" {
                    let next = !st_hk.is_mini_mode();
                    let _ = commands::window::set_mini_mode_inner(&h_hk, &st_hk, next);
                } else if st_hk.main_suspended.load(Ordering::Acquire) {
                    let st_bg = st_hk.clone();
                    match action {
                        "toggle" => {
                            let (p, _) = st_bg.audio.snapshot_state();
                            if p.playing && !p.paused {
                                st_bg.audio.pause();
                            } else {
                                let _ = st_bg.audio.resume();
                            }
                        }
                        "stop" => st_bg.audio.pause(),
                        "next" => {
                            st_bg.runtime_handle.spawn(async move {
                                st_bg.audio.skip_in_background().await;
                            });
                        }
                        "previous" => {
                            st_bg.runtime_handle.spawn(async move {
                                st_bg.audio.previous_in_background().await;
                            });
                        }
                        _ => st_hk.emit_to_main_if_awake(&h_hk, "hotkey:action", action),
                    }
                } else {
                    st_hk.emit_to_main_if_awake(&h_hk, "hotkey:action", action);
                }
            }));
            let p = st.prefs.get_merged();
            let _ = st.hotkeys.register(&p.hotkeys, p.global_media_keys_enabled);

            // Build system tray
            let _ = build_tray(&handle, st.clone());

            // Failsafe reveal task: normal startup reveals via `app_surface_ready("main")` once
            // React + initial theme have actually painted (zero white box flash).
            let h_reveal = handle.clone();
            let st_reveal = st.clone();
            st.runtime_handle.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(3000)).await;
                if !st_reveal.main_ready_revealed.load(Ordering::SeqCst) {
                    crate::commands::window::reveal_main_now(&h_reveal, &st_reveal);
                }

                // Benchmark helper: allows measuring non-CDP TrySuspend() cleanly without DevTools attached
                if let Ok(raw) = std::env::var("SPOTIBAI_AUTO_HIDE_MS") {
                    if let Ok(ms) = raw.parse::<u64>() {
                        if ms > 0 {
                            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                            let h_hide = h_reveal.clone();
                            let st_hide = st_reveal.clone();
                            let _ = h_reveal.run_on_main_thread(move || {
                                if let Some(w) = h_hide.get_webview_window("main") {
                                    let _ = w.hide();
                                    st_hide.window_visible.store(false, Ordering::Relaxed);
                                    st_hide.window_focused.store(false, Ordering::Relaxed);
                                    let _ = w.emit("window:visibility-changed", false);
                                    crate::windows::schedule_main_webview_suspend(&h_hide, &st_hide, 2500);
                                }
                            });
                        }
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Spotibai");
}

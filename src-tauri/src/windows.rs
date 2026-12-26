use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use tauri::window::Color;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use spotibai_core::ThemeMode;
use crate::state::AppState;

pub const MEMORY_TIER_NORMAL: u8 = 0;
pub const MEMORY_TIER_LOW_UNFOCUSED: u8 = 1;
pub const MEMORY_TIER_SUSPENDED: u8 = 2;

pub fn theme_bg_color(theme: ThemeMode, use_glass: bool) -> Color {
    if use_glass {
        Color(0, 0, 0, 0)
    } else if theme.is_dark() {
        Color(16, 16, 18, 255)
    } else {
        Color(234, 234, 234, 255)
    }
}

/// Identical WebView2 flags across ALL windows (Splash, Main, Mini) so they share a single
/// `CoreWebView2Environment` (one browser + GPU process, zero duplicates).
/// - Keeps native `CalculateNativeWinOcclusion` enabled so occluded windows drop tiles & image caches.
/// - Drops `--disable-background-timer-throttling` (audio/SMTC/hotkeys run 100% natively in Rust).
/// - Caps disk cache (20 MiB), media cache (1 MiB), and V8 old space (96 MiB, `--optimize-for-size`).
pub const WEBVIEW2_BROWSER_ARGS: &str = concat!(
    "--disable-features=msSmartScreenProtection,msEdgeSidebarV2,Translate,InterestFeedContentSuggestions,OptimizationHints,MediaRouter ",
    "--disable-background-networking ",
    "--disable-extensions ",
    "--disable-component-extensions-with-background-pages ",
    "--disable-sync ",
    "--no-first-run ",
    "--disable-component-update ",
    "--disable-breakpad ",
    "--disable-speech-api ",
    "--disable-notifications ",
    "--disable-print-preview ",
    "--disk-cache-size=20971520 ",
    "--media-cache-size=1048576 ",
    "--disable-gpu-shader-disk-cache ",
    "--gpu-program-cache-size-kb=2048 ",
    "--js-flags=\"--max-old-space-size=96 --optimize-for-size\" ",
    "--renderer-process-limit=1"
);

pub fn resolved_webview2_args() -> &'static str {
    static ARGS: OnceLock<String> = OnceLock::new();
    ARGS.get_or_init(|| {
        if let Ok(ov) = std::env::var("SPOTIBAI_WV2_ARGS") {
            let t = ov.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
        WEBVIEW2_BROWSER_ARGS.to_string()
    })
}

fn append_mem_log(state: &AppState, msg: &str) {
    let ts = chrono::Utc::now().to_rfc3339();
    let line = format!("[{ts}] {msg}\n");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&state.paths.log_file)
    {
        use std::io::Write;
        let _ = f.write_all(line.as_bytes());
    }
}

pub fn is_stress_mode() -> bool {
    std::env::var("SPOTIBAI_STRESS_MODE").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        || std::env::args().any(|a| a == "--stress-mode")
}

fn init_script(surface: &str, theme: ThemeMode) -> String {
    let stress = if is_stress_mode() { "true" } else { "false" };
    let theme_str = theme.as_str();
    let is_dark = if theme.is_dark() { "true" } else { "false" };
    let bg = if surface != "main" || theme.is_glass() {
        "transparent"
    } else if theme.is_dark() {
        "#101012"
    } else {
        "#EAEAEA"
    };
    format!(
        r#"(function(){{
  window.__SPOTIBAI_STRESS_MODE__ = {stress};
  window.__SPOTIBAI_SURFACE__ = "{surface}";
  window.__SPOTIBAI_INITIAL_THEME__ = "{theme_str}";
  function applyEarly() {{
    var root = document.documentElement;
    if (!root) return;
    if ("{surface}" !== "main") root.setAttribute("data-surface-mode", "{surface}");
    root.setAttribute("data-theme", "{theme_str}");
    root.classList.toggle("dark", {is_dark});
    root.style.backgroundColor = "{bg}";
    if (document.body) document.body.style.backgroundColor = "{bg}";
  }}
  applyEarly();
  document.addEventListener("DOMContentLoaded", applyEarly, {{ once: true }});
}})();"#
    )
}

fn theme_query(theme: ThemeMode) -> &'static str {
    theme.as_str()
}

pub fn create_splash_window(app: &AppHandle, state: &AppState) -> tauri::Result<WebviewWindow> {
    let prefs = state.prefs.get_merged();
    let url = format!("index.html?mode=splash&theme={}", theme_query(prefs.theme));
    let data_dir = state.paths.data_dir.join("webview2");
    let builder = WebviewWindowBuilder::new(app, "splash", WebviewUrl::App(url.into()))
        .title("Spotibai")
        .inner_size(300.0, 350.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(false)
        .always_on_top(false)
        .center()
        .visible(false)
        .data_directory(data_dir)
        .additional_browser_args(resolved_webview2_args())
        .initialization_script(&init_script("splash", prefs.theme));
    builder.build()
}

pub fn create_main_window(app: &AppHandle, state: &AppState) -> tauri::Result<WebviewWindow> {
    let prefs = state.prefs.get_merged();
    let data_dir = state.paths.data_dir.join("webview2");
    let use_glass = prefs.theme.is_glass() && !prefs.performance_mode;
    let bg = theme_bg_color(prefs.theme, use_glass);
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Spotibai")
        .inner_size(1280.0, 820.0)
        .min_inner_size(1000.0, 660.0)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .background_color(bg)
        .shadow(true)
        .center()
        .visible(false)
        .data_directory(data_dir)
        .additional_browser_args(resolved_webview2_args())
        .initialization_script(&init_script("main", prefs.theme));
    let win = builder.build()?;

    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        let h = hwnd.0 as isize;
        let theme = prefs.theme;
        let _ = win.run_on_main_thread(move || {
            spotibai_platform_win::apply_rounded_corners(h);
            spotibai_platform_win::apply_native_theme_and_material(h, theme, use_glass);
        });
    }

    let app_handle = app.clone();
    let st = state.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Focused(focused) => {
            let epoch = st.focus_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            if *focused {
                // Ignore spurious focus bounces (e.g. triggered by WebView2 SetIsVisible(false))
                // while genuinely occluded behind another app so Tier 2 never thrashes.
                #[cfg(windows)]
                if st.occluded_suspend.load(Ordering::Acquire) {
                    let is_actually_fg = app_handle
                        .get_webview_window("main")
                        .and_then(|w| w.hwnd().ok())
                        .map(|hw| {
                            let h = hw.0 as isize;
                            spotibai_platform_win::is_window_foreground(h)
                                || !spotibai_platform_win::is_window_fully_occluded(h)
                        })
                        .unwrap_or(true);
                    if !is_actually_fg {
                        return;
                    }
                }
                st.window_focused.store(true, Ordering::Relaxed);
                st.occlusion_epoch.fetch_add(1, Ordering::SeqCst);
                let mode = st.prefs.get_merged().efficiency_mode;
                st.recompute_efficiency(&app_handle, mode);
                resume_main_webview_if_suspended(&app_handle, &st);
                set_main_memory_tier_normal(&app_handle, &st);
            } else {
                // 250 ms blur debounce matching Electron v2.1.0 PowerController so clicking
                // popovers / profile cards never flickers animations or Acrylic.
                let epoch_ref = st.focus_epoch.clone();
                let st2 = st.clone();
                let h2 = app_handle.clone();
                st.runtime_handle.spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    if epoch_ref.load(Ordering::SeqCst) != epoch {
                        return;
                    }
                    st2.window_focused.store(false, Ordering::Relaxed);
                    let mode = st2.prefs.get_merged().efficiency_mode;
                    st2.recompute_efficiency(&h2, mode);
                });
            }
        }
        WindowEvent::Resized(_) => {
            if !st.main_ready_revealed.load(Ordering::Relaxed) {
                return;
            }
            if let Some(main_win) = app_handle.get_webview_window("main") {
                let is_max = main_win.is_maximized().unwrap_or(false);
                let _ = main_win.emit("window:maximized-changed", is_max);
                let minimized = main_win.is_minimized().unwrap_or(false);
                let visible = !minimized && main_win.is_visible().unwrap_or(false);
                let prev = st.window_visible.swap(visible, Ordering::Relaxed);
                if prev != visible {
                    let _ = main_win.emit("window:visibility-changed", visible);
                    let mode = st.prefs.get_merged().efficiency_mode;
                    st.recompute_efficiency(&app_handle, mode);
                    if !visible {
                        schedule_main_webview_suspend(&app_handle, &st, 2500);
                    } else {
                        resume_main_webview_if_suspended(&app_handle, &st);
                    }
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            if !st.is_quitting.load(Ordering::SeqCst) {
                api.prevent_close();
                if let Some(main_win) = app_handle.get_webview_window("main") {
                    let _ = main_win.hide();
                    st.window_visible.store(false, Ordering::Relaxed);
                    st.window_focused.store(false, Ordering::Relaxed);
                    let _ = main_win.emit("window:visibility-changed", false);
                    let mode = st.prefs.get_merged().efficiency_mode;
                    st.recompute_efficiency(&app_handle, mode);
                    schedule_main_webview_suspend(&app_handle, &st, 2500);
                }
            }
        }
        _ => {}
    });

    Ok(win)
}

pub fn create_mini_window(app: &AppHandle, state: &AppState) -> tauri::Result<WebviewWindow> {
    if let Some(existing) = app.get_webview_window("mini") {
        // Pooled lazy MiniPlayer: resume suspended WebView2 instead of destroying/recreating
        resume_mini_webview_if_suspended(app, state);
        #[cfg(windows)]
        if let Ok(hwnd) = existing.hwnd() {
            let h = hwnd.0 as isize;
            let w_clone = existing.clone();
            let bounds_path = state.paths.data_dir.join("mini-bounds.json");
            let _ = existing.run_on_main_thread(move || {
                let wa = spotibai_platform_win::monitor_work_area(h);
                let saved: Option<(i32, i32)> = std::fs::read_to_string(&bounds_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                    .and_then(|v| Some((v.get("x")?.as_i64()? as i32, v.get("y")?.as_i64()? as i32)));
                let (ix, iy) = saved.unwrap_or((wa.2 - 432, wa.3 - 108));
                let (x, y) = spotibai_platform_win::clamp_rect_to_work_area(ix, iy, 416, 92, wa, 12);
                let _ = w_clone.set_position(tauri::PhysicalPosition::new(x, y));
            });
        }
        state.mini_ready_shown.store(true, Ordering::SeqCst);
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(existing);
    }

    state.mini_ready_shown.store(false, Ordering::SeqCst);
    state.mini_suspended.store(false, Ordering::SeqCst);
    let prefs = state.prefs.get_merged();
    let url = format!("index.html?mode=mini&theme={}", theme_query(prefs.theme));
    let data_dir = state.paths.data_dir.join("webview2");
    let mut builder = WebviewWindowBuilder::new(app, "mini", WebviewUrl::App(url.into()))
        .title("Spotibai Mini")
        .inner_size(416.0, 92.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .data_directory(data_dir)
        .additional_browser_args(resolved_webview2_args())
        .initialization_script(&init_script("mini", prefs.theme));

    let saved_bounds: Option<(i32, i32)> = std::fs::read_to_string(state.paths.data_dir.join("mini-bounds.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| Some((v.get("x")?.as_i64()? as i32, v.get("y")?.as_i64()? as i32)));
    if let Some((bx, by)) = saved_bounds {
        builder = builder.position(bx as f64, by as f64);
    }

    let win = builder.build()?;
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        let h = hwnd.0 as isize;
        let w_clone = win.clone();
        let _ = win.run_on_main_thread(move || {
            let wa = spotibai_platform_win::monitor_work_area(h);
            let (ix, iy) = saved_bounds.unwrap_or((wa.2 - 432, wa.3 - 108));
            let (x, y) = spotibai_platform_win::clamp_rect_to_work_area(ix, iy, 416, 92, wa, 12);
            let _ = w_clone.set_position(tauri::PhysicalPosition::new(x, y));
        });
    }
    let _ = (LogicalPosition::new(0.0, 0.0), LogicalSize::new(416.0, 92.0));

    let app_handle = app.clone();
    let st = state.clone();
    let bounds_path = state.paths.data_dir.join("mini-bounds.json");
    win.on_window_event(move |event| {
        if let WindowEvent::Moved(pos) = event {
            let _ = std::fs::write(
                &bounds_path,
                serde_json::json!({ "x": pos.x, "y": pos.y }).to_string(),
            );
        } else if let WindowEvent::CloseRequested { api, .. } = event {
            if !st.is_quitting.load(Ordering::SeqCst) {
                api.prevent_close();
                st.is_mini_mode.store(false, Ordering::Relaxed);
                st.mini_ready_shown.store(false, Ordering::SeqCst);
                suspend_and_hide_mini_window(&app_handle, &st);
                st.emit_to_main_if_awake(&app_handle, "window:mini-mode-changed", false);
            }
        }
    });

    Ok(win)
}

pub fn destroy_splash_window(app: &AppHandle) {
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.destroy();
    }
}

pub fn destroy_mini_window(app: &AppHandle) {
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.destroy();
    }
}

/// Pools the lazily-created MiniPlayer WebView2 instead of destroying/recreating it on every
/// toggle — eliminates the v2.2.0 `+25.8 MB / +223 handle` 50x toggle leak.
pub fn suspend_and_hide_mini_window(app: &AppHandle, state: &AppState) {
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.hide();
        if !state.mini_suspended.swap(true, Ordering::SeqCst) {
            #[cfg(windows)]
            if is_suspend_enabled() {
                let _ = mini.with_webview(|wv| {
                    let controller = wv.controller();
                    let _ = spotibai_platform_win::webview2_suspend::suspend_webview2(&controller);
                });
            }
        }
    }
}

pub fn resume_mini_webview_if_suspended(app: &AppHandle, state: &AppState) {
    if !state.mini_suspended.swap(false, Ordering::SeqCst) {
        return;
    }
    #[cfg(windows)]
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.with_webview(|wv| {
            let controller = wv.controller();
            let _ = spotibai_platform_win::webview2_suspend::resume_webview2(&controller);
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

pub fn is_suspend_enabled() -> bool {
    // Phase 2.2: TrySuspend() enabled by default for 0.0% background GPU & minimal RAM.
    // Opt out only via SPOTIBAI_DISABLE_SUSPEND=1 or --stress-mode.
    !std::env::var("SPOTIBAI_DISABLE_SUSPEND")
        .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

pub fn schedule_main_webview_suspend(app: &AppHandle, state: &AppState, delay_ms: u64) {
    if is_stress_mode() || !is_suspend_enabled() || !state.main_ready_revealed.load(Ordering::Relaxed) {
        return;
    }
    let epoch = state.suspend_epoch.fetch_add(1, Ordering::SeqCst) + 1;
    let epoch_ref = state.suspend_epoch.clone();
    let handle = app.clone();
    let st = state.clone();

    state.runtime_handle.spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        if epoch_ref.load(Ordering::SeqCst) != epoch {
            return;
        }
        if st.window_visible.load(Ordering::Relaxed) && !st.is_mini_mode.load(Ordering::Relaxed) {
            return;
        }
        suspend_main_webview_now(&handle, &st);
    });
}

pub fn schedule_post_boot_trim_pulse(app: &AppHandle, state: &AppState) {
    if is_stress_mode() {
        return;
    }
    let h = app.clone();
    let st = state.clone();
    state.runtime_handle.spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(3000)).await;
        if st.memory_tier.load(Ordering::Relaxed) != MEMORY_TIER_NORMAL
            || st.main_suspended.load(Ordering::Relaxed)
        {
            return;
        }
        #[cfg(windows)]
        if let Some(win) = h.get_webview_window("main") {
            let _ = win.with_webview(|wv| {
                let controller = wv.controller();
                let _ = spotibai_platform_win::webview2_suspend::set_memory_usage_low(&controller, true);
            });
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            if !st.main_suspended.load(Ordering::Relaxed) {
                let _ = win.with_webview(|wv| {
                    let controller = wv.controller();
                    let _ = spotibai_platform_win::webview2_suspend::set_memory_usage_low(&controller, false);
                });
            }
            spotibai_platform_win::trim_current_working_set();
        }
        #[cfg(not(windows))]
        let _ = h;
    });
}

fn set_main_memory_tier_normal(app: &AppHandle, state: &AppState) {
    let prev = state.memory_tier.swap(MEMORY_TIER_NORMAL, Ordering::SeqCst);
    if prev == MEMORY_TIER_LOW_UNFOCUSED {
        #[cfg(windows)]
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.with_webview(|wv| {
                let controller = wv.controller();
                let _ = spotibai_platform_win::webview2_suspend::set_memory_usage_low(&controller, false);
            });
        }
        #[cfg(not(windows))]
        let _ = app;
    }
}

/// Single reliable Win32 foreground + occlusion memory monitor (Tier 0 <-> Tier 1 <-> Tier 2).
/// Runs independently of Tao `WindowEvent::Focused(false)` so windows covered during splash or by
/// topmost/maximized apps still reclaim RAM and suspend cleanly.
pub fn start_occlusion_memory_monitor(app: &AppHandle, state: &AppState) {
    static MONITOR_STARTED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if MONITOR_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let h = app.clone();
    let st = state.clone();
    state.runtime_handle.spawn(async move {
        let mut unfocused_ms = 0u64;
        let mut occluded_ms = 0u64;
        append_mem_log(&st, "Occlusion memory monitor started");

        loop {
            if st.is_quitting.load(Ordering::Relaxed) {
                return;
            }
            let main_susp = st.main_suspended.load(Ordering::Relaxed);
            let occ_susp = st.occluded_suspend.load(Ordering::Relaxed);

            // Minimized / hidden to tray: sleep 5 s (zero CPU & zero Win32 polling)
            if main_susp && !occ_susp {
                unfocused_ms = 0;
                occluded_ms = 0;
                tokio::time::sleep(std::time::Duration::from_millis(5000)).await;
                continue;
            }

            let sleep_ms = if occ_susp { 500 } else { 3000 };
            tokio::time::sleep(std::time::Duration::from_millis(sleep_ms)).await;
            if st.is_quitting.load(Ordering::Relaxed) {
                return;
            }

            #[cfg(windows)]
            {
                let Some(hwnd) = h
                    .get_webview_window("main")
                    .and_then(|w| w.hwnd().ok())
                    .map(|hw| hw.0 as isize)
                else {
                    continue;
                };
                if !st.window_visible.load(Ordering::Relaxed) {
                    unfocused_ms = 0;
                    occluded_ms = 0;
                    continue;
                }

                let is_fg = spotibai_platform_win::is_window_foreground(hwnd);
                let is_occ = !is_fg && spotibai_platform_win::is_window_fully_occluded(hwnd);

                if occ_susp {
                    if is_fg || !is_occ {
                        st.occluded_suspend.store(false, Ordering::SeqCst);
                        append_mem_log(&st, "Occlusion cleared -> resuming main WebView2");
                        resume_main_webview_if_suspended(&h, &st);
                        if !is_fg {
                            st.memory_tier.store(MEMORY_TIER_LOW_UNFOCUSED, Ordering::SeqCst);
                            if let Some(win) = h.get_webview_window("main") {
                                let _ = win.with_webview(|wv| {
                                    let controller = wv.controller();
                                    let _ = spotibai_platform_win::webview2_suspend::set_memory_usage_low(&controller, true);
                                });
                            }
                        }
                        occluded_ms = 0;
                    }
                    continue;
                }

                if is_fg {
                    unfocused_ms = 0;
                    occluded_ms = 0;
                    if st.memory_tier.load(Ordering::Relaxed) == MEMORY_TIER_LOW_UNFOCUSED {
                        set_main_memory_tier_normal(&h, &st);
                    }
                    continue;
                }

                unfocused_ms += sleep_ms;
                if unfocused_ms >= 15_000
                    && st.memory_tier.load(Ordering::Relaxed) == MEMORY_TIER_NORMAL
                    && !st.main_suspended.load(Ordering::Relaxed)
                {
                    st.memory_tier.store(MEMORY_TIER_LOW_UNFOCUSED, Ordering::SeqCst);
                    if let Some(win) = h.get_webview_window("main") {
                        let _ = win.with_webview(|wv| {
                            let controller = wv.controller();
                            let _ = spotibai_platform_win::webview2_suspend::set_memory_usage_low(&controller, true);
                        });
                    }
                    st.db.shrink_memory();
                    st.sources.prune_idle_caches(false);
                    append_mem_log(&st, "MemoryTier -> LowUnfocused (unfocused >= 15s)");
                }

                if is_occ && !is_stress_mode() && is_suspend_enabled() {
                    occluded_ms += sleep_ms;
                    if occluded_ms >= 15_000 && !st.main_suspended.load(Ordering::Relaxed) {
                        st.occluded_suspend.store(true, Ordering::SeqCst);
                        append_mem_log(&st, "Window fully occluded >= 15s -> promoting to Tier 2 Suspended");
                        suspend_main_webview_now(&h, &st);
                    }
                } else {
                    if occluded_ms > 0 {
                        append_mem_log(&st, &format!("Occlusion cleared early after {occluded_ms}ms"));
                    }
                    occluded_ms = 0;
                }
            }
        }
    });
}

pub fn suspend_main_webview_now(app: &AppHandle, state: &AppState) {
    if state.main_suspended.swap(true, Ordering::SeqCst) {
        return;
    }
    state.memory_tier.store(MEMORY_TIER_SUSPENDED, Ordering::SeqCst);
    state.main_suspend_confirmed.store(false, Ordering::SeqCst);
    state.audio.set_webview_suspended(true);
    state.db.shrink_memory();
    state.sources.prune_idle_caches(true);
    #[cfg(windows)]
    if let Some(win) = app.get_webview_window("main") {
        let confirmed = state.main_suspend_confirmed.clone();
        let st_log = state.clone();
        let _ = win.with_webview(move |wv| {
            let controller = wv.controller();
            let _ = spotibai_platform_win::webview2_suspend::suspend_webview2_with_cb(
                &controller,
                Box::new(move |ok| {
                    confirmed.store(ok, Ordering::SeqCst);
                    append_mem_log(
                        &st_log,
                        &format!("WebView2 TrySuspend completed: is_successful={ok}"),
                    );
                }),
            );
        });
        spotibai_platform_win::trim_process_tree_working_set();
    }
    #[cfg(not(windows))]
    let _ = app;
}

pub fn resume_main_webview_if_suspended(app: &AppHandle, state: &AppState) {
    // Cancel any pending suspend timer
    state.suspend_epoch.fetch_add(1, Ordering::SeqCst);
    state.occluded_suspend.store(false, Ordering::SeqCst);
    if !state.main_suspended.swap(false, Ordering::SeqCst) {
        return;
    }
    state.main_suspend_confirmed.store(false, Ordering::SeqCst);
    state.memory_tier.store(MEMORY_TIER_NORMAL, Ordering::SeqCst);
    #[cfg(windows)]
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.with_webview(|wv| {
            let controller = wv.controller();
            let _ = spotibai_platform_win::webview2_suspend::resume_webview2(&controller);
        });
    }
    state.audio.set_webview_suspended(false);
    state.main_reconcile_dirty.store(false, Ordering::Release);
    let (player, queue) = state.audio.snapshot_state();
    let _ = app.emit_to(
        "main",
        "audio:background-reconcile",
        serde_json::json!({ "player": player, "queue": queue }),
    );
    state.emit_efficiency_snapshot(app);
}

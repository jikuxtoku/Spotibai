use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State};
use serde::{Deserialize, Serialize};
use spotibai_core::{EfficiencyMode, EfficiencyRuntimeState, MiniPlayerStateSnapshot, ThemeMode};
use crate::state::AppState;
use crate::tray::{update_tray_tooltip, TrayStatePayload};
use crate::windows::{
    create_mini_window, destroy_splash_window, is_stress_mode,
    resume_main_webview_if_suspended, schedule_main_webview_suspend, suspend_and_hide_mini_window,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum MiniPlayerCommand {
    Toggle,
    Next,
    Previous,
    SetVolume { volume: u32 },
    Expand,
}

pub fn restore_main_window(app: &AppHandle, state: &AppState) {
    if state.is_mini_mode.load(Ordering::Relaxed) {
        let _ = set_mini_mode_inner(app, state, false);
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        state.window_visible.store(true, Ordering::Relaxed);
        state.window_focused.store(true, Ordering::Relaxed);
        let _ = win.emit("window:visibility-changed", true);
        resume_main_webview_if_suspended(app, state);
        state.emit_efficiency_snapshot(app);
    }
}

pub fn reveal_main_now(app: &AppHandle, state: &AppState) {
    if state.main_ready_revealed.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = app.emit("backend:status", state.engine_status.read().clone());
    restore_main_window(app, state);
    destroy_splash_window(app);
    crate::windows::schedule_post_boot_trim_pulse(app, state);
    crate::windows::start_occlusion_memory_monitor(app, state);
}

fn show_mini_and_hide_main(app: &AppHandle, state: &AppState) {
    if !state.is_mini_mode.load(Ordering::Relaxed) {
        return;
    }
    if state.mini_ready_shown.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.show();
        let _ = mini.set_focus();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    state.window_visible.store(false, Ordering::Relaxed);
    let _ = app.emit_to("main", "window:visibility-changed", false);
    schedule_main_webview_suspend(app, state, 2500);
}

pub fn set_mini_mode_inner(app: &AppHandle, state: &AppState, enabled: bool) -> Result<bool, String> {
    state.is_mini_mode.store(enabled, Ordering::Relaxed);
    if enabled {
        let already_pooled = app.get_webview_window("mini").is_some();
        let _ = create_mini_window(app, state).map_err(|e| e.to_string())?;
        state.emit_to_main_if_awake(app, "window:mini-mode-changed", true);
        state.emit_to_main_if_awake(app, "mini:request-state", ());
        if already_pooled {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.hide();
            }
            state.window_visible.store(false, Ordering::Relaxed);
            state.emit_to_main_if_awake(app, "window:visibility-changed", false);
            schedule_main_webview_suspend(app, state, 2500);
        } else {
            // Failsafe: show mini after 700 ms if `app_surface_ready("mini")` hasn't fired yet.
            let app_c = app.clone();
            let st_c = state.clone();
            state.runtime_handle.spawn(async move {
                tokio::time::sleep(Duration::from_millis(700)).await;
                show_mini_and_hide_main(&app_c, &st_c);
            });
        }
    } else {
        state.mini_ready_shown.store(false, Ordering::SeqCst);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
            state.window_visible.store(true, Ordering::Relaxed);
            state.window_focused.store(true, Ordering::Relaxed);
            resume_main_webview_if_suspended(app, state);
            state.emit_efficiency_snapshot(app);
            let _ = main.emit("window:mini-mode-changed", false);
        }
        suspend_and_hide_mini_window(app, state);
    }
    Ok(enabled)
}

#[tauri::command]
pub async fn window_minimize(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
    Ok(())
}

#[tauri::command]
pub async fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    let Some(w) = app.get_webview_window("main") else { return Ok(false) };
    let is_max = w.is_maximized().unwrap_or(false);
    if is_max {
        let _ = w.unmaximize();
        Ok(false)
    } else {
        let _ = w.maximize();
        Ok(true)
    }
}

#[tauri::command]
pub async fn window_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
        state.window_visible.store(false, Ordering::Relaxed);
        state.window_focused.store(false, Ordering::Relaxed);
        let _ = w.emit("window:visibility-changed", false);
        let mode = state.prefs.get_merged().efficiency_mode;
        state.recompute_efficiency(&app, mode);
        schedule_main_webview_suspend(&app, &state, 2500);
    }
    Ok(())
}

#[tauri::command]
pub async fn window_is_maximized(app: AppHandle) -> Result<bool, String> {
    Ok(app
        .get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false))
}

#[tauri::command]
pub async fn window_set_mini_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    set_mini_mode_inner(&app, &state, enabled)
}

#[tauri::command]
pub async fn window_is_mini_mode(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.is_mini_mode())
}

#[tauri::command]
pub async fn theme_set_native(
    app: AppHandle,
    state: State<'_, AppState>,
    theme: ThemeMode,
) -> Result<String, String> {
    let st = state.inner().clone();
    let p = tokio::task::spawn_blocking(move || {
        let mut patch = serde_json::Map::new();
        if let Ok(v) = serde_json::to_value(theme) {
            patch.insert("theme".into(), v);
        }
        st.prefs.patch(serde_json::Value::Object(patch))
    })
    .await
    .map_err(|e| e.to_string())?;
    let use_glass = theme.is_glass() && !p.performance_mode && !state.efficiency_state.read().active;
    state.apply_material_now(&app, theme, use_glass);
    Ok(theme.as_str().to_string())
}

#[tauri::command]
pub async fn splash_set_expanded(app: AppHandle, expanded: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("splash") {
        let h = if expanded { 460.0 } else { 350.0 };
        let _ = win.set_size(LogicalSize::new(300.0, h));
    }
    Ok(())
}

#[tauri::command]
pub async fn splash_abort(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.begin_quit(&app);
    Ok(())
}

#[tauri::command]
pub async fn splash_open_offline(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    reveal_main_now(&app, &state);
    Ok(())
}

#[tauri::command]
pub async fn mini_push_state(
    app: AppHandle,
    state: State<'_, AppState>,
    snapshot: MiniPlayerStateSnapshot,
) -> Result<(), String> {
    *state.mini_state.lock() = Some(snapshot.clone());
    let _ = app.emit_to("mini", "mini:state-update", &snapshot);
    Ok(())
}

#[tauri::command]
pub async fn mini_get_state(
    state: State<'_, AppState>,
) -> Result<Option<MiniPlayerStateSnapshot>, String> {
    Ok(state.mini_state.lock().clone())
}

#[tauri::command]
pub async fn mini_send_command(
    app: AppHandle,
    state: State<'_, AppState>,
    command: MiniPlayerCommand,
) -> Result<(), String> {
    if matches!(command, MiniPlayerCommand::Expand) {
        let _ = set_mini_mode_inner(&app, &state, false);
        return Ok(());
    }
    // Wake main if suspended so React state stays synced
    resume_main_webview_if_suspended(&app, &state);
    let _ = app.emit_to("main", "mini:command", &command);
    Ok(())
}

#[tauri::command]
pub async fn efficiency_get_state(
    state: State<'_, AppState>,
) -> Result<EfficiencyRuntimeState, String> {
    Ok(state.efficiency_state.read().clone())
}

#[tauri::command]
pub async fn efficiency_set_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: EfficiencyMode,
) -> Result<EfficiencyRuntimeState, String> {
    Ok(state.set_efficiency_mode(&app, mode))
}

#[tauri::command]
pub async fn tray_update_state(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: TrayStatePayload,
) -> Result<(), String> {
    *state.tray.last_state.lock() = payload.clone();
    update_tray_tooltip(&app, &payload);
    Ok(())
}

#[tauri::command]
pub async fn app_reveal_main(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    reveal_main_now(&app, &state);
    Ok(())
}

#[tauri::command]
pub async fn app_surface_ready(
    app: AppHandle,
    state: State<'_, AppState>,
    surface: String,
) -> Result<(), String> {
    match surface.as_str() {
        "splash" => {
            if !state.main_ready_revealed.load(Ordering::Relaxed) {
                {
                    let mut slot = state.splash_shown_at.lock();
                    if slot.is_none() {
                        *slot = Some(Instant::now());
                    }
                }
                if let Some(splash) = app.get_webview_window("splash") {
                    let _ = splash.show();
                }
            }
        }
        "mini" => {
            show_mini_and_hide_main(&app, &state);
        }
        _ => {
            // Respect a 250 ms anti-flicker splash floor when splash was actually shown
            if !is_stress_mode() {
                let shown_at = *state.splash_shown_at.lock();
                if let Some(t) = shown_at {
                    let elapsed = t.elapsed();
                    let floor = Duration::from_millis(250);
                    if elapsed < floor {
                        tokio::time::sleep(floor - elapsed).await;
                    }
                }
            }
            reveal_main_now(&app, &state);
        }
    }
    Ok(())
}

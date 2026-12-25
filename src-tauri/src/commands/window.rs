use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State};
use serde::{Deserialize, Serialize};
use spotibai_core::{EfficiencyMode, EfficiencyRuntimeState, MiniPlayerStateSnapshot, ThemeMode};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum MiniPlayerCommand {
    Toggle,
    Next,
    Previous,
    SetVolume { volume: u32 },
    Expand,
}
use crate::state::AppState;
use crate::tray::{update_tray_tooltip, TrayStatePayload};
use crate::windows::{
    create_mini_window, destroy_mini_window, destroy_splash_window,
    resume_main_webview_if_suspended, schedule_main_webview_suspend,
};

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
        let mode = state.prefs.get_merged().efficiency_mode;
        state.recompute_efficiency(app, mode);
    }
}

pub fn set_mini_mode_inner(app: &AppHandle, state: &AppState, enabled: bool) -> Result<bool, String> {
    state.is_mini_mode.store(enabled, Ordering::Relaxed);
    if enabled {
        let _ = create_mini_window(app, state).map_err(|e| e.to_string())?;
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.hide();
        }
        state.window_visible.store(false, Ordering::Relaxed);
        let _ = app.emit_to("main", "window:mini-mode-changed", true);
        let _ = app.emit_to("main", "mini:request-state", ());
        schedule_main_webview_suspend(app, state, 2500);
    } else {
        destroy_mini_window(app);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
            state.window_visible.store(true, Ordering::Relaxed);
            state.window_focused.store(true, Ordering::Relaxed);
            resume_main_webview_if_suspended(app, state);
            let _ = main.emit("window:visibility-changed", true);
            let _ = main.emit("window:mini-mode-changed", false);
        }
    }
    Ok(enabled)
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> bool {
    let Some(w) = app.get_webview_window("main") else { return false };
    let is_max = w.is_maximized().unwrap_or(false);
    if is_max {
        let _ = w.unmaximize();
        false
    } else {
        let _ = w.maximize();
        true
    }
}

#[tauri::command]
pub fn window_close(app: AppHandle, state: State<'_, AppState>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
        state.window_visible.store(false, Ordering::Relaxed);
        state.window_focused.store(false, Ordering::Relaxed);
        let _ = w.emit("window:visibility-changed", false);
        let mode = state.prefs.get_merged().efficiency_mode;
        state.recompute_efficiency(&app, mode);
        schedule_main_webview_suspend(&app, &state, 2500);
    }
}

#[tauri::command]
pub fn window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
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
pub fn window_is_mini_mode(state: State<'_, AppState>) -> bool {
    state.is_mini_mode()
}

#[tauri::command]
pub fn theme_set_native(app: AppHandle, state: State<'_, AppState>, theme: ThemeMode) -> String {
    let mut patch = serde_json::Map::new();
    patch.insert("theme".into(), serde_json::to_value(theme).unwrap());
    let p = state.prefs.patch(serde_json::Value::Object(patch));
    let use_glass = theme.is_glass() && !p.performance_mode && !state.efficiency_state.read().active;
    state.apply_material_now(&app, theme, use_glass);
    theme.as_str().to_string()
}

#[tauri::command]
pub fn splash_set_expanded(app: AppHandle, expanded: bool) {
    if let Some(win) = app.get_webview_window("splash") {
        let h = if expanded { 460.0 } else { 350.0 };
        let _ = win.set_size(LogicalSize::new(300.0, h));
    }
}

#[tauri::command]
pub fn splash_abort(app: AppHandle, state: State<'_, AppState>) {
    state.begin_quit(&app);
}

#[tauri::command]
pub fn splash_open_offline(app: AppHandle, state: State<'_, AppState>) {
    state.main_ready_revealed.store(true, Ordering::SeqCst);
    destroy_splash_window(&app);
    restore_main_window(&app, &state);
}

#[tauri::command]
pub fn mini_push_state(
    app: AppHandle,
    state: State<'_, AppState>,
    snapshot: MiniPlayerStateSnapshot,
) {
    *state.mini_state.lock() = Some(snapshot.clone());
    let _ = app.emit_to("mini", "mini:state-update", &snapshot);
}

#[tauri::command]
pub fn mini_get_state(state: State<'_, AppState>) -> Option<MiniPlayerStateSnapshot> {
    state.mini_state.lock().clone()
}

#[tauri::command]
pub fn mini_send_command(app: AppHandle, state: State<'_, AppState>, command: MiniPlayerCommand) {
    if matches!(command, MiniPlayerCommand::Expand) {
        let _ = set_mini_mode_inner(&app, &state, false);
        return;
    }
    // Wake main if suspended so React state stays synced
    resume_main_webview_if_suspended(&app, &state);
    let _ = app.emit_to("main", "mini:command", &command);
}

#[tauri::command]
pub fn efficiency_get_state(state: State<'_, AppState>) -> EfficiencyRuntimeState {
    state.efficiency_state.read().clone()
}

#[tauri::command]
pub fn efficiency_set_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: EfficiencyMode,
) -> EfficiencyRuntimeState {
    state.set_efficiency_mode(&app, mode)
}

#[tauri::command]
pub fn tray_update_state(app: AppHandle, state: State<'_, AppState>, payload: TrayStatePayload) {
    *state.tray.last_state.lock() = payload.clone();
    update_tray_tooltip(&app, &payload);
}

#[tauri::command]
pub fn app_reveal_main(app: AppHandle, state: State<'_, AppState>) {
    if !state.main_ready_revealed.swap(true, Ordering::SeqCst) {
        destroy_splash_window(&app);
        restore_main_window(&app, &state);
    }
}

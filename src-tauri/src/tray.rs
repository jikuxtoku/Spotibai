use parking_lot::Mutex;
use std::sync::Arc;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use spotibai_core::{strip_emojis, EfficiencyMode};
use crate::state::AppState;

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatePayload {
    #[serde(default)]
    pub connected: bool,
    pub track_title: Option<String>,
    pub playing: Option<bool>,
    #[allow(dead_code)]
    pub is_mini: Option<bool>,
}

pub struct TrayController {
    pub last_state: Arc<Mutex<TrayStatePayload>>,
}

impl Default for TrayController {
    fn default() -> Self {
        Self {
            last_state: Arc::new(Mutex::new(TrayStatePayload::default())),
        }
    }
}

pub fn build_tray(app: &AppHandle, state: AppState) -> Result<(), Box<dyn std::error::Error>> {
    let header = MenuItem::with_id(app, "header", "Spotibai — Ready", false, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let toggle = MenuItem::with_id(app, "toggle", "Play / Pause", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Next Track", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "previous", "Previous Track", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let mini = CheckMenuItem::with_id(app, "toggle-mini", "Mini-Player", true, false, None::<&str>)?;

    let eff_off = CheckMenuItem::with_id(app, "eff-off", "Off", true, false, None::<&str>)?;
    let eff_auto = CheckMenuItem::with_id(app, "eff-auto", "Automatic", true, true, None::<&str>)?;
    let eff_on = CheckMenuItem::with_id(app, "eff-on", "On", true, false, None::<&str>)?;
    let eff_menu = Submenu::with_items(app, "Efficiency Mode", true, &[&eff_off, &eff_auto, &eff_on])?;

    let show_hide = MenuItem::with_id(app, "show-hide", "Show / Hide Spotibai", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Spotibai", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&header, &sep1, &toggle, &next, &prev, &sep2, &mini, &eff_menu, &show_hide, &sep3, &quit],
    )?;

    let icon_bytes = include_bytes!("../../apps/re-zero/resources/tray-icon.png");
    let icon = tauri::image::Image::from_bytes(icon_bytes)?;

    let state_for_menu = state.clone();
    TrayIconBuilder::with_id("spotibai-tray")
        .icon(icon)
        .tooltip("Spotibai — Ready")
        .menu(&menu)
        .on_menu_event(move |app, event| {
            let id = event.id().as_ref();
            match id {
                "toggle" | "next" | "previous" => {
                    if state_for_menu.main_suspended.load(std::sync::atomic::Ordering::Acquire) {
                        let st_bg = state_for_menu.clone();
                        let act = id.to_string();
                        st_bg.runtime_handle.spawn(async move {
                            match act.as_str() {
                                "toggle" => {
                                    let (p, _) = st_bg.audio.snapshot_state();
                                    if p.playing && !p.paused {
                                        st_bg.audio.pause();
                                    } else {
                                        let _ = st_bg.audio.resume();
                                    }
                                }
                                "next" => st_bg.audio.skip_in_background().await,
                                "previous" => st_bg.audio.previous_in_background().await,
                                _ => {}
                            }
                        });
                    } else {
                        state_for_menu.emit_to_main_if_awake(app, "tray:action", id);
                    }
                }
                "toggle-mini" => {
                    let app_c = app.clone();
                    let st_c = state_for_menu.clone();
                    state_for_menu.runtime_handle.spawn(async move {
                        let next_mini = !st_c.is_mini_mode();
                        let _ = crate::commands::window::set_mini_mode_inner(&app_c, &st_c, next_mini);
                    });
                }
                "eff-off" | "eff-auto" | "eff-on" => {
                    let mode = match id {
                        "eff-off" => EfficiencyMode::Off,
                        "eff-on" => EfficiencyMode::On,
                        _ => EfficiencyMode::Auto,
                    };
                    let app_c = app.clone();
                    let st_c = state_for_menu.clone();
                    state_for_menu.runtime_handle.spawn(async move {
                        st_c.set_efficiency_mode(&app_c, mode);
                    });
                }
                "show-hide" => {
                    let app_c = app.clone();
                    let st_c = state_for_menu.clone();
                    state_for_menu.runtime_handle.spawn(async move {
                        if let Some(win) = app_c.get_webview_window("main") {
                            if win.is_visible().unwrap_or(false) {
                                let _ = win.hide();
                                st_c.window_visible.store(false, std::sync::atomic::Ordering::Relaxed);
                                st_c.window_focused.store(false, std::sync::atomic::Ordering::Relaxed);
                                let _ = win.emit("window:visibility-changed", false);
                                let mode = st_c.prefs.get_merged().efficiency_mode;
                                st_c.recompute_efficiency(&app_c, mode);
                                crate::windows::schedule_main_webview_suspend(&app_c, &st_c, 2500);
                            } else {
                                crate::commands::window::restore_main_window(&app_c, &st_c);
                            }
                        }
                    });
                }
                "quit" => {
                    let app_c = app.clone();
                    let st_c = state_for_menu.clone();
                    state_for_menu.runtime_handle.spawn(async move {
                        st_c.begin_quit(&app_c);
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(move |tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app_c = tray.app_handle().clone();
                let st_c = state.clone();
                state.runtime_handle.spawn(async move {
                    crate::commands::window::restore_main_window(&app_c, &st_c);
                });
            }
        })
        .build(app)?;

    Ok(())
}

pub fn update_tray_tooltip(app: &AppHandle, payload: &TrayStatePayload) {
    let Some(tray) = app.tray_by_id("spotibai-tray") else { return };
    let status = if payload.connected { "Ready" } else { "Offline" };
    let mut tip = format!("Spotibai — {status}");
    if let Some(ref title) = payload.track_title {
        let clean = strip_emojis(title);
        if !clean.is_empty() {
            let prefix = if payload.playing.unwrap_or(false) {
                "Now Playing: "
            } else {
                "Paused: "
            };
            tip = format!("Spotibai — {status}\n{prefix}{clean}");
        }
    }
    let truncated: String = tip.chars().take(127).collect();
    let _ = tray.set_tooltip(Some(&truncated));
}

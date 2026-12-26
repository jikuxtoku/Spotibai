use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Instant;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use tauri::ipc::Channel;
use tokio::sync::Notify;
use tauri::{AppHandle, Emitter, Manager};
use spotibai_audio::PlaybackCoordinator;
use spotibai_core::{
    AudioTelemetryFrame, EfficiencyMode, EfficiencyRuntimeState, EngineStartupStatus,
    MiniPlayerStateSnapshot, ThemeMode,
};
use spotibai_db::Database;
use spotibai_platform_win::{
    evaluate_efficiency, AppPaths, DiscordRpcController, HotkeyManager, SmtcController,
};
use spotibai_sources::SourceService;
use crate::prefs::PrefsStore;
use crate::tray::TrayController;

#[derive(Clone)]
pub struct AppState {
    pub paths: AppPaths,
    pub db: Database,
    pub sources: SourceService,
    pub audio: PlaybackCoordinator,
    pub prefs: PrefsStore,
    pub smtc: SmtcController,
    pub discord_rpc: DiscordRpcController,
    pub hotkeys: HotkeyManager,
    pub tray: Arc<TrayController>,
    pub runtime_handle: tokio::runtime::Handle,
    pub engine_status: Arc<RwLock<EngineStartupStatus>>,
    pub efficiency_state: Arc<RwLock<EfficiencyRuntimeState>>,
    pub mini_state: Arc<Mutex<Option<MiniPlayerStateSnapshot>>>,
    pub telemetry_channel: Arc<Mutex<Option<Channel<AudioTelemetryFrame>>>>,
    pub is_mini_mode: Arc<AtomicBool>,
    pub window_visible: Arc<AtomicBool>,
    pub window_focused: Arc<AtomicBool>,
    pub is_quitting: Arc<AtomicBool>,
    pub main_suspended: Arc<AtomicBool>,
    pub mini_suspended: Arc<AtomicBool>,
    pub main_suspend_confirmed: Arc<AtomicBool>,
    pub main_reconcile_dirty: Arc<AtomicBool>,
    pub occluded_suspend: Arc<AtomicBool>,
    /// 0 = Normal (focused & visible), 1 = LowUnfocused (>15s blur), 2 = Suspended (hidden/min/occluded)
    pub memory_tier: Arc<AtomicU8>,
    pub main_ready_revealed: Arc<AtomicBool>,
    pub last_material_key: Arc<Mutex<String>>,
    pub suspend_epoch: Arc<AtomicU64>,
    pub occlusion_epoch: Arc<AtomicU64>,
    pub material_epoch: Arc<AtomicU64>,
    pub focus_epoch: Arc<AtomicU64>,
    pub splash_shown_at: Arc<Mutex<Option<Instant>>>,
    pub mini_ready_shown: Arc<AtomicBool>,
    pub remote_art_inflight: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    pub remote_art_writes: Arc<AtomicU64>,
}

impl AppState {
    pub fn is_mini_mode(&self) -> bool {
        self.is_mini_mode.load(Ordering::Relaxed)
    }

    /// Suppresses non-essential IPC emits to `"main"` while `TrySuspend()` is active so
    /// background playback/efficiency events never block or wake the suspended WebView2.
    pub fn emit_to_main_if_awake<S: Serialize + Clone>(&self, app: &AppHandle, event: &str, payload: S) {
        if self.main_suspended.load(Ordering::Acquire) {
            self.main_reconcile_dirty.store(true, Ordering::Release);
            return;
        }
        let _ = app.emit_to("main", event, payload);
    }

    pub fn set_engine_status(&self, app: &AppHandle, status: EngineStartupStatus) {
        *self.engine_status.write() = status.clone();
        self.emit_to_main_if_awake(app, "backend:status", status.clone());
        if self.is_mini_mode.load(Ordering::Relaxed) {
            let _ = app.emit_to("mini", "backend:status", status);
        }
    }

    pub fn set_efficiency_mode(&self, app: &AppHandle, mode: EfficiencyMode) -> EfficiencyRuntimeState {
        let mut patch = serde_json::Map::new();
        patch.insert("efficiencyMode".into(), serde_json::to_value(mode).unwrap());
        patch.insert("performanceMode".into(), serde_json::Value::Bool(mode == EfficiencyMode::On));
        let _ = self.prefs.patch(serde_json::Value::Object(patch));
        self.recompute_efficiency(app, mode)
    }

    pub fn recompute_efficiency(&self, app: &AppHandle, mode: EfficiencyMode) -> EfficiencyRuntimeState {
        let vis = self.window_visible.load(Ordering::Relaxed);
        let foc = self.window_focused.load(Ordering::Relaxed);
        let next = evaluate_efficiency(mode, vis, foc);
        let prev = self.efficiency_state.read().clone();
        *self.efficiency_state.write() = next.clone();

        let hard_freeze = !next.window_visible || !next.window_focused || next.fullscreen_game;
        let suspend_acrylic = next.active || hard_freeze;
        self.sources.media_cache.set_background_throttle(suspend_acrylic);

        if next != prev {
            self.emit_to_main_if_awake(app, "efficiency:state-changed", &next);
            if self.is_mini_mode.load(Ordering::Relaxed) {
                let _ = app.emit_to("mini", "efficiency:state-changed", &next);
            }
            self.emit_to_main_if_awake(app, "window:power-state-changed", hard_freeze);
            let delay_ms = if !next.window_visible || matches!(mode, EfficiencyMode::On | EfficiencyMode::Off) {
                0
            } else if suspend_acrylic {
                2500 // Alt-Tab deferral prevents DX11 fullscreen DWM stalls
            } else {
                450
            };
            self.schedule_material_update(app, suspend_acrylic, delay_ms);
        }
        next
    }

    pub fn schedule_material_update(&self, app: &AppHandle, suspend_acrylic: bool, delay_ms: u64) {
        let epoch = self.material_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        let epoch_ref = self.material_epoch.clone();
        let this = self.clone();
        let handle = app.clone();

        let apply = move || {
            if epoch_ref.load(Ordering::SeqCst) != epoch {
                return;
            }
            let p = this.prefs.get_merged();
            let use_glass = p.theme.is_glass() && !p.performance_mode && !suspend_acrylic;
            this.apply_material_now(&handle, p.theme, use_glass);
        };

        if delay_ms == 0 {
            apply();
        } else {
            self.runtime_handle.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                apply();
            });
        }
    }

    pub fn emit_efficiency_snapshot(&self, app: &AppHandle) {
        let vis = self.window_visible.load(Ordering::Relaxed);
        let foc = self.window_focused.load(Ordering::Relaxed);
        let mode = self.prefs.get_merged().efficiency_mode;
        let next = evaluate_efficiency(mode, vis, foc);
        *self.efficiency_state.write() = next.clone();
        let hard_freeze = !next.window_visible || !next.window_focused || next.fullscreen_game;
        self.sources.media_cache.set_background_throttle(next.active || hard_freeze);
        self.emit_to_main_if_awake(app, "efficiency:state-changed", &next);
        if self.is_mini_mode.load(Ordering::Relaxed) {
            let _ = app.emit_to("mini", "efficiency:state-changed", &next);
        }
        self.emit_to_main_if_awake(app, "window:power-state-changed", hard_freeze);
        self.emit_to_main_if_awake(app, "window:visibility-changed", vis);
    }

    pub fn apply_material_now(&self, app: &AppHandle, theme: ThemeMode, use_glass: bool) {
        let Some(win) = app.get_webview_window("main") else { return };
        let key = format!("main|{}|{}", theme.as_str(), if use_glass { "glass" } else { "solid" });
        {
            let mut lk = self.last_material_key.lock();
            if *lk == key {
                return;
            }
            *lk = key;
        }
        let bg = crate::windows::theme_bg_color(theme, use_glass);
        let _ = win.set_background_color(Some(bg));
        #[cfg(windows)]
        if let Ok(hwnd) = win.hwnd() {
            let h = hwnd.0 as isize;
            let _ = win.run_on_main_thread(move || {
                spotibai_platform_win::apply_native_theme_and_material(h, theme, use_glass);
            });
        }
    }

    pub fn begin_quit(&self, app: &AppHandle) {
        self.is_quitting.store(true, Ordering::SeqCst);
        let _ = app.emit("app:before-quit", ());
        crate::windows::destroy_mini_window(app);
        self.audio.flush_session_sync();
        self.audio.stop();
        self.hotkeys.unregister_all();
        self.sources.yt_dlp.kill_all_sync();
        self.discord_rpc.clear_and_shutdown_sync();
        self.smtc.clear();
        app.exit(0);
    }
}

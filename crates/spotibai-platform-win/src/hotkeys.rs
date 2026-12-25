use std::sync::Arc;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyRegisterResult {
    pub ok: bool,
    pub failed: Vec<String>,
}

pub type HotkeyActionCallback = Arc<dyn Fn(&'static str) + Send + Sync>;

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::{self, JoinHandle};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
        MOD_SHIFT, MOD_WIN, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PLAY_PAUSE, VK_MEDIA_PREV_TRACK,
        VK_MEDIA_STOP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, PostThreadMessageW, MSG, WM_HOTKEY, WM_QUIT,
    };
    use parking_lot::Mutex;
    use spotibai_core::HotkeysConfig;
    use super::{HotkeyActionCallback, HotkeyRegisterResult};

    struct LoopHandle {
        thread_id: u32,
        join: Option<JoinHandle<()>>,
        stop: Arc<AtomicBool>,
    }

    #[derive(Clone)]
    pub struct HotkeyManager {
        loop_handle: Arc<Mutex<Option<LoopHandle>>>,
        callback: Arc<Mutex<Option<HotkeyActionCallback>>>,
    }

    impl Default for HotkeyManager {
        fn default() -> Self {
            Self::new()
        }
    }

    impl HotkeyManager {
        pub fn new() -> Self {
            Self {
                loop_handle: Arc::new(Mutex::new(None)),
                callback: Arc::new(Mutex::new(None)),
            }
        }

        pub fn set_callback(&self, cb: HotkeyActionCallback) {
            *self.callback.lock() = Some(cb);
        }

        pub fn unregister_all(&self) {
            if let Some(mut h) = self.loop_handle.lock().take() {
                h.stop.store(true, Ordering::Release);
                unsafe {
                    let _ = PostThreadMessageW(h.thread_id, WM_QUIT, Default::default(), Default::default());
                }
                if let Some(j) = h.join.take() {
                    let _ = j.join();
                }
            }
        }

        pub fn register(&self, config: &HotkeysConfig, enabled: bool) -> HotkeyRegisterResult {
            self.unregister_all();
            if !enabled {
                return HotkeyRegisterResult { ok: true, failed: Vec::new() };
            }

            let specs: Vec<(i32, &'static str, String)> = vec![
                (1, "toggle", config.play_pause.clone()),
                (2, "next", config.next.clone()),
                (3, "previous", config.previous.clone()),
                (4, "stop", config.stop.clone()),
                (5, "toggle-mini", config.mini_player.clone()),
            ];

            let (tx, rx) = std::sync::mpsc::channel::<(u32, Vec<String>)>();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = stop.clone();
            let cb_ref = self.callback.clone();

            let join = thread::Builder::new()
                .name("spotibai-hotkeys".into())
                .spawn(move || unsafe {
                    let tid = GetCurrentThreadId();
                    let mut failed = Vec::new();
                    let mut registered = Vec::new();
                    let mut id_to_action = std::collections::HashMap::new();

                    for (id, action, accel) in specs {
                        if accel.trim().is_empty() {
                            continue;
                        }
                        if let Some((mods, vk)) = parse_accelerator(&accel) {
                            if RegisterHotKey(Some(HWND::default()), id, mods | MOD_NOREPEAT, vk).is_ok() {
                                registered.push(id);
                                id_to_action.insert(id, action);
                            } else {
                                failed.push(accel);
                            }
                        } else {
                            failed.push(accel);
                        }
                    }

                    let _ = tx.send((tid, failed));
                    let mut msg = MSG::default();
                    while !stop_c.load(Ordering::Acquire) {
                        let ret = GetMessageW(&mut msg, None, 0, 0);
                        if ret.0 <= 0 {
                            break;
                        }
                        if msg.message == WM_HOTKEY {
                            let id = msg.wParam.0 as i32;
                            if let Some(&action) = id_to_action.get(&id) {
                                if let Some(cb) = cb_ref.lock().clone() {
                                    cb(action);
                                }
                            }
                        }
                    }

                    for id in registered {
                        let _ = UnregisterHotKey(Some(HWND::default()), id);
                    }
                })
                .ok();

            let (tid, failed) = rx.recv().unwrap_or((0, Vec::new()));
            *self.loop_handle.lock() = Some(LoopHandle { thread_id: tid, join, stop });
            HotkeyRegisterResult {
                ok: failed.is_empty(),
                failed,
            }
        }
    }

    fn parse_accelerator(accel: &str) -> Option<(HOT_KEY_MODIFIERS, u32)> {
        let mut mods = HOT_KEY_MODIFIERS(0);
        let mut vk: Option<u32> = None;
        for part in accel.split('+').map(str::trim) {
            match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" | "commandorcontrol" | "cmdorctrl" => mods |= MOD_CONTROL,
                "shift" => mods |= MOD_SHIFT,
                "alt" | "option" => mods |= MOD_ALT,
                "super" | "meta" | "win" => mods |= MOD_WIN,
                "mediaplaypause" => vk = Some(VK_MEDIA_PLAY_PAUSE.0 as u32),
                "medianexttrack" => vk = Some(VK_MEDIA_NEXT_TRACK.0 as u32),
                "mediaprevioustrack" => vk = Some(VK_MEDIA_PREV_TRACK.0 as u32),
                "mediastop" => vk = Some(VK_MEDIA_STOP.0 as u32),
                "space" => vk = Some(0x20),
                "up" => vk = Some(0x26),
                "down" => vk = Some(0x28),
                "left" => vk = Some(0x25),
                "right" => vk = Some(0x27),
                s if s.len() == 1 => {
                    let b = s.as_bytes()[0].to_ascii_uppercase();
                    if b.is_ascii_alphanumeric() {
                        vk = Some(b as u32);
                    }
                }
                _ => {}
            }
        }
        Some((mods, vk?))
    }
}

#[cfg(not(windows))]
mod imp {
    use spotibai_core::HotkeysConfig;
    use super::{HotkeyActionCallback, HotkeyRegisterResult};
    #[derive(Clone, Default)]
    pub struct HotkeyManager;
    impl HotkeyManager {
        pub fn new() -> Self { Self }
        pub fn set_callback(&self, _cb: HotkeyActionCallback) {}
        pub fn register(&self, _config: &HotkeysConfig, _enabled: bool) -> HotkeyRegisterResult {
            HotkeyRegisterResult { ok: true, failed: Vec::new() }
        }
        pub fn unregister_all(&self) {}
    }
}

pub use imp::HotkeyManager;

use std::sync::Arc;

pub type SmtcActionCallback = Arc<dyn Fn(&'static str, Option<f64>) + Send + Sync>;

#[cfg(windows)]
mod imp {
    use std::sync::Arc;
    use parking_lot::Mutex;
    use tracing::warn;
    use windows::core::{HSTRING, Interface};
    use windows::Foundation::TypedEventHandler;
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, SystemMediaTransportControls,
        SystemMediaTransportControlsButton, SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;
    use super::SmtcActionCallback;

    #[derive(Clone)]
    pub struct SmtcController {
        smtc: Arc<Mutex<Option<SystemMediaTransportControls>>>,
        action_cb: Arc<Mutex<Option<SmtcActionCallback>>>,
    }

    // COM WinRT proxy is agile across threads
    unsafe impl Send for SmtcController {}
    unsafe impl Sync for SmtcController {}

    impl Default for SmtcController {
        fn default() -> Self {
            Self::new()
        }
    }

    impl SmtcController {
        pub fn new() -> Self {
            Self {
                smtc: Arc::new(Mutex::new(None)),
                action_cb: Arc::new(Mutex::new(None)),
            }
        }

        pub fn set_action_callback(&self, cb: SmtcActionCallback) {
            *self.action_cb.lock() = Some(cb);
        }

        pub fn attach_window(&self, hwnd: isize) {
            unsafe {
                let interop: Result<ISystemMediaTransportControlsInterop, _> =
                    windows::core::factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>();
                let Ok(interop) = interop else {
                    warn!("ISystemMediaTransportControlsInterop factory unavailable");
                    return;
                };
                let Ok(smtc): Result<SystemMediaTransportControls, _> = interop.GetForWindow(HWND(hwnd as *mut _)) else {
                    warn!("SMTC GetForWindow failed");
                    return;
                };
                let _ = smtc.SetIsEnabled(true);
                let _ = smtc.SetIsPlayEnabled(true);
                let _ = smtc.SetIsPauseEnabled(true);
                let _ = smtc.SetIsNextEnabled(true);
                let _ = smtc.SetIsPreviousEnabled(true);
                let _ = smtc.SetIsStopEnabled(true);

                let cb_ref = self.action_cb.clone();
                let handler = TypedEventHandler::<
                    SystemMediaTransportControls,
                    SystemMediaTransportControlsButtonPressedEventArgs,
                >::new(move |_, args| {
                    if let Some(a) = args.as_ref() {
                        if let Ok(btn) = a.Button() {
                            let action = match btn {
                                SystemMediaTransportControlsButton::Play => Some("play"),
                                SystemMediaTransportControlsButton::Pause => Some("pause"),
                                SystemMediaTransportControlsButton::Next => Some("next"),
                                SystemMediaTransportControlsButton::Previous => Some("previous"),
                                SystemMediaTransportControlsButton::Stop => Some("stop"),
                                _ => None,
                            };
                            if let Some(act) = action {
                                if let Some(cb) = cb_ref.lock().clone() {
                                    cb(act, None);
                                }
                            }
                        }
                    }
                    Ok(())
                });
                let _ = smtc.ButtonPressed(&handler);
                let _ = Interface::as_raw(&smtc);
                *self.smtc.lock() = Some(smtc);
            }
        }

        pub fn sync(
            &self,
            title: Option<&str>,
            artist: Option<&str>,
            album: Option<&str>,
            status: &str,
            position_ms: f64,
            duration_ms: f64,
        ) {
            let g = self.smtc.lock();
            let Some(ref smtc) = *g else { return };
            let playback = match status {
                "playing" => MediaPlaybackStatus::Playing,
                "paused" => MediaPlaybackStatus::Paused,
                "loading" | "buffering" => MediaPlaybackStatus::Changing,
                "stopped" | "idle" => MediaPlaybackStatus::Stopped,
                _ => MediaPlaybackStatus::Closed,
            };
            let _ = smtc.SetPlaybackStatus(playback);
            if let Ok(updater) = smtc.DisplayUpdater() {
                let _ = updater.SetType(MediaPlaybackType::Music);
                if let Ok(props) = updater.MusicProperties() {
                    let _ = props.SetTitle(&HSTRING::from(title.unwrap_or("Spotibai")));
                    let _ = props.SetArtist(&HSTRING::from(artist.unwrap_or("")));
                    let _ = props.SetAlbumTitle(&HSTRING::from(album.unwrap_or("Spotibai")));
                }
                let _ = updater.Update();
            }
            if duration_ms > 0.0 {
                if let Ok(tl) = SystemMediaTransportControlsTimelineProperties::new() {
                    let start = windows::Foundation::TimeSpan { Duration: 0 };
                    let end = windows::Foundation::TimeSpan {
                        Duration: (duration_ms * 10_000.0) as i64,
                    };
                    let pos = windows::Foundation::TimeSpan {
                        Duration: (position_ms.clamp(0.0, duration_ms) * 10_000.0) as i64,
                    };
                    let _ = tl.SetStartTime(start);
                    let _ = tl.SetEndTime(end);
                    let _ = tl.SetMinSeekTime(start);
                    let _ = tl.SetMaxSeekTime(end);
                    let _ = tl.SetPosition(pos);
                    let _ = smtc.UpdateTimelineProperties(&tl);
                }
            }
        }

        pub fn clear(&self) {
            let g = self.smtc.lock();
            if let Some(ref smtc) = *g {
                let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);
                if let Ok(updater) = smtc.DisplayUpdater() {
                    let _ = updater.ClearAll();
                    let _ = updater.Update();
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::SmtcActionCallback;
    #[derive(Clone, Default)]
    pub struct SmtcController;
    impl SmtcController {
        pub fn new() -> Self { Self }
        pub fn set_action_callback(&self, _cb: SmtcActionCallback) {}
        pub fn attach_window(&self, _hwnd: isize) {}
        pub fn sync(&self, _: Option<&str>, _: Option<&str>, _: Option<&str>, _: &str, _: f64, _: f64) {}
        pub fn clear(&self) {}
    }
}

pub use imp::SmtcController;

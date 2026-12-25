#[cfg(windows)]
pub mod imp {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::IsZoomed;
    use spotibai_core::ThemeMode;

    pub fn is_window_maximized(hwnd: isize) -> bool {
        unsafe { IsZoomed(HWND(hwnd as *mut _)).as_bool() }
    }

    pub fn apply_rounded_corners(hwnd: isize) {
        unsafe {
            let pref = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                HWND(hwnd as *mut _),
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &pref as *const _ as *const _,
                std::mem::size_of_val(&pref) as u32,
            );
        }
    }

    pub fn apply_native_theme_and_material(hwnd: isize, theme: ThemeMode, use_glass: bool) {
        let dark_val: i32 = if theme.is_dark() { 1 } else { 0 };
        unsafe {
            let _ = DwmSetWindowAttribute(
                HWND(hwnd as *mut _),
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_val as *const _ as *const _,
                std::mem::size_of_val(&dark_val) as u32,
            );
        }

        // Uses window-vibrancy 0.8.1 matching Tauri's HWND wrapper
        let rwh = raw_hwnd(hwnd);
        if use_glass {
            let tint = if theme.is_dark() {
                Some((18, 18, 22, 160))
            } else {
                Some((244, 244, 248, 180))
            };
            let _ = window_vibrancy::apply_acrylic(&rwh, tint);
        } else {
            let _ = window_vibrancy::clear_acrylic(&rwh);
            let _ = window_vibrancy::clear_mica(&rwh);
        }
    }

    struct RawHwnd(isize);
    impl raw_window_handle::HasWindowHandle for RawHwnd {
        fn window_handle(&self) -> Result<raw_window_handle::WindowHandle<'_>, raw_window_handle::HandleError> {
            use std::num::NonZeroIsize;
            let nz = NonZeroIsize::new(self.0).ok_or(raw_window_handle::HandleError::Unavailable)?;
            let h = raw_window_handle::Win32WindowHandle::new(nz);
            Ok(unsafe { raw_window_handle::WindowHandle::borrow_raw(raw_window_handle::RawWindowHandle::Win32(h)) })
        }
    }

    fn raw_hwnd(hwnd: isize) -> RawHwnd {
        RawHwnd(hwnd)
    }

    /// Returns `(left, top, right, bottom)` work area for the monitor nearest `hwnd`.
    pub fn monitor_work_area(hwnd: isize) -> (i32, i32, i32, i32) {
        unsafe {
            let hmon = MonitorFromWindow(HWND(hwnd as *mut _), MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut info).as_bool() {
                let r = info.rcWork;
                (r.left, r.top, r.right, r.bottom)
            } else {
                (0, 0, 1920, 1080)
            }
        }
    }

    pub fn clamp_rect_to_work_area(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        work: (i32, i32, i32, i32),
        margin: i32,
    ) -> (i32, i32) {
        let min_x = work.0 + margin;
        let min_y = work.1 + margin;
        let max_x = (work.2 - w - margin).max(min_x);
        let max_y = (work.3 - h - margin).max(min_y);
        (x.clamp(min_x, max_x), y.clamp(min_y, max_y))
    }
}

#[cfg(not(windows))]
pub mod imp {
    use spotibai_core::ThemeMode;
    pub fn is_window_maximized(_hwnd: isize) -> bool { false }
    pub fn apply_rounded_corners(_hwnd: isize) {}
    pub fn apply_native_theme_and_material(_hwnd: isize, _theme: ThemeMode, _use_glass: bool) {}
    pub fn monitor_work_area(_hwnd: isize) -> (i32, i32, i32, i32) { (0, 0, 1920, 1080) }
    pub fn clamp_rect_to_work_area(x: i32, y: i32, _w: i32, _h: i32, _work: (i32, i32, i32, i32), _m: i32) -> (i32, i32) { (x, y) }
}

pub use imp::*;

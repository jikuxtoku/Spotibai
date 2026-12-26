#[cfg(windows)]
pub mod imp {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAKED,
        DWMWA_EXTENDED_FRAME_BOUNDS, DWMWA_USE_IMMERSIVE_DARK_MODE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    use windows::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, GetMonitorInfoW, MonitorFromWindow,
        MONITORINFO, MONITOR_DEFAULTTONEAREST, NULLREGION, RGN_DIFF,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetLayeredWindowAttributes, GetWindow, GetWindowLongW, GetWindowRect,
        IsIconic, IsWindowVisible, IsZoomed, GWL_EXSTYLE, GW_HWNDPREV, LWA_ALPHA, WS_EX_LAYERED,
        WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    pub fn is_window_foreground(hwnd: isize) -> bool {
        unsafe { GetForegroundWindow() == HWND(hwnd as *mut _) }
    }
    use spotibai_core::ThemeMode;

    struct HrgnGuard(windows::Win32::Graphics::Gdi::HRGN);
    impl Drop for HrgnGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = DeleteObject(self.0.into());
                }
            }
        }
    }

    /// Walks Win32 z-order above `hwnd` and returns `true` iff opaque, visible, non-cloaked
    /// top-level windows completely cover `hwnd`'s rectangle.
    pub fn is_window_fully_occluded(hwnd: isize) -> bool {
        unsafe {
            let target = HWND(hwnd as *mut _);
            if !IsWindowVisible(target).as_bool() || IsIconic(target).as_bool() {
                return false;
            }
            let mut target_rect = RECT::default();
            if DwmGetWindowAttribute(
                target,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut target_rect as *mut _ as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_err()
                && GetWindowRect(target, &mut target_rect).is_err()
            {
                return false;
            }
            // Clamp target to its monitor work area so invisible resize frames or taskbar strips
            // never block occlusion detection behind a maximized app.
            let wa = monitor_work_area(hwnd);
            target_rect.left = target_rect.left.max(wa.0);
            target_rect.top = target_rect.top.max(wa.1);
            target_rect.right = target_rect.right.min(wa.2);
            target_rect.bottom = target_rect.bottom.min(wa.3);
            if target_rect.right <= target_rect.left || target_rect.bottom <= target_rect.top {
                return false;
            }

            let remaining = HrgnGuard(CreateRectRgn(
                target_rect.left,
                target_rect.top,
                target_rect.right,
                target_rect.bottom,
            ));
            if remaining.0.is_invalid() {
                return false;
            }

            let mut cur = GetWindow(target, GW_HWNDPREV).ok();
            let mut steps = 0usize;
            while let Some(above) = cur {
                steps += 1;
                if steps > 512 {
                    break;
                }
                if IsWindowVisible(above).as_bool() && !IsIconic(above).as_bool() {
                    let ex_style = GetWindowLongW(above, GWL_EXSTYLE) as u32;
                    let is_tool = (ex_style & WS_EX_TOOLWINDOW.0) != 0;
                    let is_clickthrough = (ex_style & WS_EX_TRANSPARENT.0) != 0;
                    let mut is_translucent = false;
                    if (ex_style & WS_EX_LAYERED.0) != 0 {
                        let mut alpha = 255u8;
                        let mut flags = windows::Win32::UI::WindowsAndMessaging::LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
                        if GetLayeredWindowAttributes(above, None, Some(&mut alpha), Some(&mut flags)).is_ok()
                            && (flags.0 & LWA_ALPHA.0) != 0
                            && alpha < 250
                        {
                            is_translucent = true;
                        }
                    }
                    let mut cloaked = 0u32;
                    let _ = DwmGetWindowAttribute(
                        above,
                        DWMWA_CLOAKED,
                        &mut cloaked as *mut _ as *mut _,
                        std::mem::size_of::<u32>() as u32,
                    );
                    if !is_tool && !is_clickthrough && !is_translucent && cloaked == 0 {
                        let mut r = RECT::default();
                        if GetWindowRect(above, &mut r).is_ok()
                            && r.right > r.left
                            && r.bottom > r.top
                        {
                            // Skip non-overlapping windows quickly before touching GDI regions
                            if r.left < target_rect.right
                                && r.right > target_rect.left
                                && r.top < target_rect.bottom
                                && r.bottom > target_rect.top
                            {
                                let cover = HrgnGuard(CreateRectRgn(r.left, r.top, r.right, r.bottom));
                                if !cover.0.is_invalid() {
                                    let res = CombineRgn(Some(remaining.0), Some(remaining.0), Some(cover.0), RGN_DIFF);
                                    if res == NULLREGION {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
                cur = GetWindow(above, GW_HWNDPREV).ok();
            }
            false
        }
    }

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
    pub fn is_window_foreground(_hwnd: isize) -> bool { false }
    pub fn is_window_fully_occluded(_hwnd: isize) -> bool { false }
    pub fn is_window_maximized(_hwnd: isize) -> bool { false }
    pub fn apply_rounded_corners(_hwnd: isize) {}
    pub fn apply_native_theme_and_material(_hwnd: isize, _theme: ThemeMode, _use_glass: bool) {}
    pub fn monitor_work_area(_hwnd: isize) -> (i32, i32, i32, i32) { (0, 0, 1920, 1080) }
    pub fn clamp_rect_to_work_area(x: i32, y: i32, _w: i32, _h: i32, _work: (i32, i32, i32, i32), _m: i32) -> (i32, i32) { (x, y) }
}

pub use imp::*;

/// Pure rectangle occlusion helper (also used for cross-platform unit tests).
pub fn is_rect_fully_covered(target: (i32, i32, i32, i32), covers: &[(i32, i32, i32, i32)]) -> bool {
    let (tx0, ty0, tx1, ty1) = target;
    if tx1 <= tx0 || ty1 <= ty0 {
        return false;
    }
    let mut rem = vec![target];
    for &(cx0, cy0, cx1, cy1) in covers {
        if cx1 <= cx0 || cy1 <= cy0 {
            continue;
        }
        let mut next = Vec::new();
        for (rx0, ry0, rx1, ry1) in rem {
            if cx0 >= rx1 || cx1 <= rx0 || cy0 >= ry1 || cy1 <= ry0 {
                next.push((rx0, ry0, rx1, ry1));
                continue;
            }
            if cy0 > ry0 {
                next.push((rx0, ry0, rx1, cy0));
            }
            if cy1 < ry1 {
                next.push((rx0, cy1, rx1, ry1));
            }
            let oy0 = ry0.max(cy0);
            let oy1 = ry1.min(cy1);
            if cx0 > rx0 {
                next.push((rx0, oy0, cx0, oy1));
            }
            if cx1 < rx1 {
                next.push((cx1, oy0, rx1, oy1));
            }
        }
        rem = next;
        if rem.is_empty() {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occlusion_rect_math_handles_all_cases() {
        let target = (100, 100, 500, 400);
        assert!(!is_rect_fully_covered(target, &[]));
        assert!(!is_rect_fully_covered(target, &[(0, 0, 300, 500)]));
        assert!(is_rect_fully_covered(target, &[(0, 0, 1920, 1080)]));
        assert!(is_rect_fully_covered(
            target,
            &[(100, 100, 300, 400), (300, 100, 500, 400)]
        ));
    }
}

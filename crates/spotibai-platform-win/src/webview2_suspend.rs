#[cfg(windows)]
pub mod imp {
    use tracing::{info, warn};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2_19, ICoreWebView2_3,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    /// Hints WebView2 Chromium to aggressively release caches, V8 old-space, and GPU tiles
    /// (`COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW`) or restore normal budget.
    pub fn set_memory_usage_low(controller: &ICoreWebView2Controller, low: bool) -> Result<(), String> {
        unsafe {
            let core = controller
                .CoreWebView2()
                .map_err(|e| format!("CoreWebView2() failed: {e}"))?;
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let level = if low {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                core19
                    .SetMemoryUsageTargetLevel(level)
                    .map_err(|e| format!("SetMemoryUsageTargetLevel failed: {e}"))?;
            }
        }
        Ok(())
    }

    /// Calls `SetMemoryUsageTargetLevel(LOW)` -> `SetIsVisible(FALSE)` -> `ICoreWebView2_3::TrySuspend()`
    /// and invokes `on_done(is_successful)` once WebView2 completes suspension.
    pub fn suspend_webview2_with_cb(
        controller: &ICoreWebView2Controller,
        on_done: Box<dyn FnOnce(bool) + Send + 'static>,
    ) -> Result<(), String> {
        let _ = set_memory_usage_low(controller, true);
        let cb_cell = std::sync::Mutex::new(Some(on_done));
        unsafe {
            controller
                .SetIsVisible(false)
                .map_err(|e| format!("SetIsVisible(false) failed: {e}"))?;
            let core = controller
                .CoreWebView2()
                .map_err(|e| format!("CoreWebView2() failed: {e}"))?;
            let core3: ICoreWebView2_3 = core
                .cast()
                .map_err(|e| format!("cast ICoreWebView2_3 failed: {e}"))?;
            let handler = TrySuspendCompletedHandler::create(Box::new(move |hr, is_successful| {
                let ok = hr.is_ok() && is_successful;
                if ok {
                    info!("WebView2 TrySuspend succeeded (is_successful=true) — trimming owned process tree");
                } else {
                    warn!("WebView2 TrySuspend completed hr={hr:?} is_successful={is_successful}");
                }
                crate::process_metrics::trim_process_tree_working_set();
                if let Some(cb) = cb_cell.lock().ok().and_then(|mut g| g.take()) {
                    cb(ok);
                }
                Ok(())
            }));
            core3
                .TrySuspend(&handler)
                .map_err(|e| format!("TrySuspend failed: {e}"))?;
        }
        Ok(())
    }

    pub fn suspend_webview2(controller: &ICoreWebView2Controller) -> Result<(), String> {
        suspend_webview2_with_cb(controller, Box::new(|_| {}))
    }

    /// Restores `SetIsVisible(TRUE)`, `Resume()`, and `SetMemoryUsageTargetLevel(NORMAL)`.
    pub fn resume_webview2(controller: &ICoreWebView2Controller) -> Result<(), String> {
        unsafe {
            controller
                .SetIsVisible(true)
                .map_err(|e| format!("SetIsVisible(true) failed: {e}"))?;
            let core = controller
                .CoreWebView2()
                .map_err(|e| format!("CoreWebView2() failed: {e}"))?;
            let core3: ICoreWebView2_3 = core
                .cast()
                .map_err(|e| format!("cast ICoreWebView2_3 failed: {e}"))?;
            core3
                .Resume()
                .map_err(|e| format!("Resume failed: {e}"))?;
        }
        let _ = set_memory_usage_low(controller, false);
        Ok(())
    }
}

#[cfg(not(windows))]
pub mod imp {}

pub use imp::*;

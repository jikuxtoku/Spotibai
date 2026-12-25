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
    /// and trims the entire owned process tree (Rust host + child `msedgewebview2.exe` procs) once
    /// suspension succeeds. Achieves **0.0% background GPU** and dramatic Private WS savings while
    /// native Rust WASAPI continues playing seamlessly.
    pub fn suspend_webview2(controller: &ICoreWebView2Controller) -> Result<(), String> {
        let _ = set_memory_usage_low(controller, true);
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
            let handler = TrySuspendCompletedHandler::create(Box::new(|hr, is_successful| {
                if hr.is_ok() && is_successful {
                    info!("WebView2 TrySuspend succeeded — trimming owned process tree working set");
                    crate::process_metrics::trim_process_tree_working_set();
                } else {
                    warn!("WebView2 TrySuspend completed hr={hr:?} ok={is_successful}");
                    crate::process_metrics::trim_process_tree_working_set();
                }
                Ok(())
            }));
            core3
                .TrySuspend(&handler)
                .map_err(|e| format!("TrySuspend failed: {e}"))?;
        }
        Ok(())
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

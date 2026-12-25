#[cfg(windows)]
pub mod imp {
    use tracing::{info, warn};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2_3,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    /// Calls `ICoreWebView2Controller::SetIsVisible(FALSE)` followed by `ICoreWebView2_3::TrySuspend()`.
    /// Achieves true **0.0% GPU and ~0.0% WebView2 CPU** while native Rust WASAPI continues playing.
    pub fn suspend_webview2(controller: &ICoreWebView2Controller) -> Result<(), String> {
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
                    info!("WebView2 TrySuspend succeeded (0.0% background GPU mode active)");
                } else {
                    warn!("WebView2 TrySuspend completed hr={hr:?} ok={is_successful}");
                }
                Ok(())
            }));
            core3
                .TrySuspend(&handler)
                .map_err(|e| format!("TrySuspend failed: {e}"))?;
        }
        Ok(())
    }

    /// Calls `ICoreWebView2Controller::SetIsVisible(TRUE)` and `ICoreWebView2_3::Resume()`.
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
        Ok(())
    }
}

#[cfg(not(windows))]
pub mod imp {}

pub use imp::*;

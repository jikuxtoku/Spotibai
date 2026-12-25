#[cfg(windows)]
pub mod imp {
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, K32EmptyWorkingSet, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentThread, GetGuiResources, GetProcessHandleCount,
        SetThreadPriority, GR_GDIOBJECTS, GR_USEROBJECTS, THREAD_PRIORITY_BELOW_NORMAL,
    };

    #[derive(Debug, Clone, Copy, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessMetrics {
        pub private_usage_bytes: u64,
        pub working_set_bytes: u64,
        pub handle_count: u32,
        pub gdi_objects: u32,
        pub user_objects: u32,
    }

    pub fn current_process_metrics() -> ProcessMetrics {
        unsafe {
            let proc = GetCurrentProcess();
            let mut pmc = PROCESS_MEMORY_COUNTERS_EX {
                cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                ..Default::default()
            };
            let _ = GetProcessMemoryInfo(
                proc,
                &mut pmc as *mut _ as *mut _,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            );
            let mut handles = 0u32;
            let _ = GetProcessHandleCount(proc, &mut handles);
            let gdi = GetGuiResources(proc, GR_GDIOBJECTS);
            let user = GetGuiResources(proc, GR_USEROBJECTS);
            ProcessMetrics {
                private_usage_bytes: pmc.PrivateUsage as u64,
                working_set_bytes: pmc.WorkingSetSize as u64,
                handle_count: handles,
                gdi_objects: gdi,
                user_objects: user,
            }
        }
    }

    pub fn set_current_thread_below_normal() {
        unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        }
    }

    pub fn trim_current_working_set() {
        unsafe {
            let _ = K32EmptyWorkingSet(GetCurrentProcess());
        }
    }
}

#[cfg(not(windows))]
pub mod imp {
    #[derive(Debug, Clone, Copy, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessMetrics {
        pub private_usage_bytes: u64,
        pub working_set_bytes: u64,
        pub handle_count: u32,
        pub gdi_objects: u32,
        pub user_objects: u32,
    }
    pub fn current_process_metrics() -> ProcessMetrics { ProcessMetrics::default() }
    pub fn set_current_thread_below_normal() {}
    pub fn trim_current_working_set() {}
}

pub use imp::*;

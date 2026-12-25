#[cfg(windows)]
pub mod imp {
    use std::collections::{HashMap, HashSet, VecDeque};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, K32EmptyWorkingSet, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, GetGuiResources,
        GetProcessHandleCount, OpenProcess, SetThreadPriority, GR_GDIOBJECTS, GR_USEROBJECTS,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, THREAD_PRIORITY_BELOW_NORMAL,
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

    /// Walks ONLY our own descendant process tree (our spawned `msedgewebview2.exe` children)
    /// and trims their working sets after `TrySuspend()` succeeds, then trims the Rust host.
    pub fn trim_process_tree_working_set() {
        unsafe {
            let self_pid = GetCurrentProcessId();
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                trim_current_working_set();
                return;
            };

            let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snap, &mut entry).is_ok() {
                loop {
                    children_by_parent
                        .entry(entry.th32ParentProcessID)
                        .or_default()
                        .push(entry.th32ProcessID);
                    if Process32NextW(snap, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);

            let mut visited = HashSet::new();
            let mut queue = VecDeque::new();
            queue.push_back(self_pid);
            while let Some(pid) = queue.pop_front() {
                if !visited.insert(pid) {
                    continue;
                }
                if pid != self_pid {
                    if let Ok(h) = OpenProcess(
                        PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        pid,
                    ) {
                        let _ = K32EmptyWorkingSet(h);
                        let _ = CloseHandle(h);
                    }
                }
                if let Some(kids) = children_by_parent.get(&pid) {
                    for &k in kids {
                        queue.push_back(k);
                    }
                }
            }

            trim_current_working_set();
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
    pub fn trim_process_tree_working_set() {}
}

pub use imp::*;

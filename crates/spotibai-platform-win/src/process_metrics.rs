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

    #[derive(Debug, Clone, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessRoleMetrics {
        pub pid: u32,
        pub role: String,
        pub private_working_set_bytes: u64,
        pub working_set_bytes: u64,
        pub commit_bytes: u64,
        pub handle_count: u32,
    }

    #[derive(Debug, Clone, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessTreeMetrics {
        pub host_pid: u32,
        pub total_private_working_set_bytes: u64,
        pub total_working_set_bytes: u64,
        pub total_commit_bytes: u64,
        pub total_handles: u32,
        pub roles: Vec<ProcessRoleMetrics>,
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

    /// Trims working set of a single process by PID.
    pub fn trim_single_process_working_set(pid: u32) -> bool {
        unsafe {
            if pid == GetCurrentProcessId() {
                return K32EmptyWorkingSet(GetCurrentProcess()).as_bool();
            }
            if let Ok(h) = OpenProcess(
                PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                pid,
            ) {
                let ok = K32EmptyWorkingSet(h).as_bool();
                let _ = CloseHandle(h);
                return ok;
            }
            false
        }
    }

    /// Collects Working Set, Commit, and Handle metrics for the current Rust host and all
    /// owned descendant processes (e.g., child `msedgewebview2.exe` processes).
    pub fn collect_process_tree_metrics() -> ProcessTreeMetrics {
        unsafe {
            let self_pid = GetCurrentProcessId();
            let mut roles = Vec::new();
            let mut total_ws = 0u64;
            let mut total_commit = 0u64;
            let mut total_handles = 0u32;

            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                let cur = current_process_metrics();
                return ProcessTreeMetrics {
                    host_pid: self_pid,
                    total_private_working_set_bytes: 0,
                    total_working_set_bytes: cur.working_set_bytes,
                    total_commit_bytes: cur.private_usage_bytes,
                    total_handles: cur.handle_count,
                    roles: vec![ProcessRoleMetrics {
                        pid: self_pid,
                        role: "rust-host".into(),
                        private_working_set_bytes: 0,
                        working_set_bytes: cur.working_set_bytes,
                        commit_bytes: cur.private_usage_bytes,
                        handle_count: cur.handle_count,
                    }],
                };
            };

            let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
            let mut names_by_pid: HashMap<u32, String> = HashMap::new();
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snap, &mut entry).is_ok() {
                loop {
                    let pid = entry.th32ProcessID;
                    children_by_parent
                        .entry(entry.th32ParentProcessID)
                        .or_default()
                        .push(pid);
                    let end = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    names_by_pid.insert(pid, String::from_utf16_lossy(&entry.szExeFile[..end]));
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
                let (ws, commit, handles) = if pid == self_pid {
                    let m = current_process_metrics();
                    (m.working_set_bytes, m.private_usage_bytes, m.handle_count)
                } else if let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                    let mut pmc = PROCESS_MEMORY_COUNTERS_EX {
                        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                        ..Default::default()
                    };
                    let _ = GetProcessMemoryInfo(
                        h,
                        &mut pmc as *mut _ as *mut _,
                        std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                    );
                    let mut hc = 0u32;
                    let _ = GetProcessHandleCount(h, &mut hc);
                    let _ = CloseHandle(h);
                    (pmc.WorkingSetSize as u64, pmc.PrivateUsage as u64, hc)
                } else {
                    (0, 0, 0)
                };
                if ws > 0 || commit > 0 || handles > 0 {
                    let role = if pid == self_pid {
                        "rust-host".to_string()
                    } else {
                        names_by_pid
                            .get(&pid)
                            .cloned()
                            .unwrap_or_else(|| "child".to_string())
                    };
                    total_ws += ws;
                    total_commit += commit;
                    total_handles += handles;
                    roles.push(ProcessRoleMetrics {
                        pid,
                        role,
                        private_working_set_bytes: 0,
                        working_set_bytes: ws,
                        commit_bytes: commit,
                        handle_count: handles,
                    });
                }
                if let Some(kids) = children_by_parent.get(&pid) {
                    for &k in kids {
                        queue.push_back(k);
                    }
                }
            }

            ProcessTreeMetrics {
                host_pid: self_pid,
                total_private_working_set_bytes: 0,
                total_working_set_bytes: total_ws,
                total_commit_bytes: total_commit,
                total_handles,
                roles,
            }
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
    #[derive(Debug, Clone, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessRoleMetrics {
        pub pid: u32,
        pub role: String,
        pub private_working_set_bytes: u64,
        pub working_set_bytes: u64,
        pub commit_bytes: u64,
        pub handle_count: u32,
    }
    #[derive(Debug, Clone, Default, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProcessTreeMetrics {
        pub host_pid: u32,
        pub total_private_working_set_bytes: u64,
        pub total_working_set_bytes: u64,
        pub total_commit_bytes: u64,
        pub total_handles: u32,
        pub roles: Vec<ProcessRoleMetrics>,
    }
    pub fn current_process_metrics() -> ProcessMetrics { ProcessMetrics::default() }
    pub fn collect_process_tree_metrics() -> ProcessTreeMetrics { ProcessTreeMetrics::default() }
    pub fn set_current_thread_below_normal() {}
    pub fn trim_current_working_set() {}
    pub fn trim_single_process_working_set(_pid: u32) -> bool { false }
    pub fn trim_process_tree_working_set() {}
}

pub use imp::*;

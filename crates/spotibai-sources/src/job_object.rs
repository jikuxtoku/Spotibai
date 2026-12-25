#[cfg(windows)]
mod imp {
    use std::sync::Arc;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    struct JobHandle(HANDLE);
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl Drop for JobHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    #[derive(Clone)]
    pub struct KillOnCloseJob(Arc<JobHandle>);

    impl KillOnCloseJob {
        pub fn new() -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(None, None).ok()?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok.is_err() {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(Arc::new(JobHandle(job))))
            }
        }

        pub fn assign_pid(&self, pid: u32) -> bool {
            unsafe {
                let Ok(proc_handle) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
                else {
                    return false;
                };
                let ok = AssignProcessToJobObject(self.0 .0, proc_handle).is_ok();
                let _ = CloseHandle(proc_handle);
                ok
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    #[derive(Clone)]
    pub struct KillOnCloseJob;
    impl KillOnCloseJob {
        pub fn new() -> Option<Self> { Some(Self) }
        pub fn assign_pid(&self, _pid: u32) -> bool { true }
    }
}

pub use imp::KillOnCloseJob;

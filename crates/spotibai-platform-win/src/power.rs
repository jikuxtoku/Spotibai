use spotibai_core::{compute_efficiency_state, ComputeEfficiencyInput, EfficiencyMode, EfficiencyRuntimeState};

#[cfg(windows)]
pub fn query_system_power() -> (bool, bool, bool) {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    let mut on_battery = false;
    let mut power_saver = false;
    let mut fullscreen_game = false;
    unsafe {
        let mut sps = SYSTEM_POWER_STATUS::default();
        if GetSystemPowerStatus(&mut sps).is_ok() {
            // ACLineStatus == 0 means running on battery
            on_battery = sps.ACLineStatus == 0;
            // SystemStatusFlag == 1 means Battery Saver is ON
            power_saver = sps.SystemStatusFlag == 1;
        }
        if let Ok(state) = SHQueryUserNotificationState() {
            fullscreen_game = state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_BUSY;
        }
    }
    (on_battery, power_saver, fullscreen_game)
}

#[cfg(not(windows))]
pub fn query_system_power() -> (bool, bool, bool) {
    (false, false, false)
}

pub fn evaluate_efficiency(
    mode: EfficiencyMode,
    window_visible: bool,
    window_focused: bool,
) -> EfficiencyRuntimeState {
    let (on_battery, power_saver, fullscreen_game) = query_system_power();
    compute_efficiency_state(ComputeEfficiencyInput {
        mode,
        on_battery,
        power_saver,
        fullscreen_game,
        window_focused,
        window_visible,
    })
}

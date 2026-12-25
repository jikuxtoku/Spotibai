use crate::types::{EfficiencyMode, EfficiencyReason, EfficiencyRuntimeState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ComputeEfficiencyInput {
    pub mode: EfficiencyMode,
    pub on_battery: bool,
    pub power_saver: bool,
    pub fullscreen_game: bool,
    pub window_focused: bool,
    pub window_visible: bool,
}

pub fn compute_efficiency_state(input: ComputeEfficiencyInput) -> EfficiencyRuntimeState {
    let mut active = false;
    let mut reason = EfficiencyReason::Inactive;

    match input.mode {
        EfficiencyMode::On => {
            active = true;
            reason = EfficiencyReason::Manual;
        }
        EfficiencyMode::Off => {}
        EfficiencyMode::Auto => {
            if !input.window_visible {
                active = true;
                reason = if input.fullscreen_game {
                    EfficiencyReason::FullscreenGame
                } else {
                    EfficiencyReason::Unfocused
                };
            } else if input.fullscreen_game {
                active = true;
                reason = EfficiencyReason::FullscreenGame;
            } else if !input.window_focused {
                active = true;
                reason = EfficiencyReason::Unfocused;
            } else if input.power_saver {
                active = true;
                reason = EfficiencyReason::PowerSaver;
            } else if input.on_battery {
                active = true;
                reason = EfficiencyReason::Battery;
            }
        }
    }

    EfficiencyRuntimeState {
        mode: input.mode,
        active,
        reason,
        on_battery: input.on_battery,
        power_saver: input.power_saver,
        fullscreen_game: input.fullscreen_game,
        window_focused: input.window_focused,
        window_visible: input.window_visible,
    }
}

pub fn should_suspend_window_effects(state: &EfficiencyRuntimeState) -> bool {
    state.active || !state.window_visible || !state.window_focused || state.fullscreen_game
}

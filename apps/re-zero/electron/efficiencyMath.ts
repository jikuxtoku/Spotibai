import type { EfficiencyMode } from '@kaijin-re-zero/shared';

export type EfficiencyReason =
  | 'manual'
  | 'battery'
  | 'power-saver'
  | 'fullscreen-game'
  | 'unfocused'
  | 'inactive';

export interface EfficiencyRuntimeState {
  mode: EfficiencyMode;
  active: boolean;
  reason: EfficiencyReason;
  onBattery: boolean;
  powerSaver: boolean;
  fullscreenGame: boolean;
  windowFocused: boolean;
  windowVisible: boolean;
}

export interface ComputeEfficiencyInput {
  mode: EfficiencyMode;
  onBattery: boolean;
  powerSaver: boolean;
  fullscreenGame: boolean;
  windowFocused: boolean;
  windowVisible: boolean;
}

/**
 * Pure state matrix helper for Efficiency Mode (unit-testable in Node without Electron).
 * - `'on'`  -> always active (`manual`)
 * - `'off'` -> never active (`inactive`); background window compositor silence is handled separately
 * - `'auto'` -> active on battery, Windows power saver, fullscreen game, hidden/minimized, or unfocused
 */
export function computeEfficiencyState(input: ComputeEfficiencyInput): EfficiencyRuntimeState {
  let active = false;
  let reason: EfficiencyReason = 'inactive';

  if (input.mode === 'on') {
    active = true;
    reason = 'manual';
  } else if (input.mode === 'auto') {
    if (!input.windowVisible) {
      active = true;
      reason = input.fullscreenGame ? 'fullscreen-game' : 'unfocused';
    } else if (input.fullscreenGame) {
      active = true;
      reason = 'fullscreen-game';
    } else if (!input.windowFocused) {
      active = true;
      reason = 'unfocused';
    } else if (input.powerSaver) {
      active = true;
      reason = 'power-saver';
    } else if (input.onBattery) {
      active = true;
      reason = 'battery';
    }
  }

  return {
    mode: input.mode,
    active,
    reason,
    onBattery: input.onBattery,
    powerSaver: input.powerSaver,
    fullscreenGame: input.fullscreenGame,
    windowFocused: input.windowFocused,
    windowVisible: input.windowVisible,
  };
}

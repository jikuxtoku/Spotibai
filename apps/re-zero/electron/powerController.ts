import { powerMonitor } from 'electron';
import type { EfficiencyMode } from '@kaijin-re-zero/shared';
import {
  computeEfficiencyState,
  type ComputeEfficiencyInput,
  type EfficiencyReason,
  type EfficiencyRuntimeState,
} from './efficiencyMath';

export {
  computeEfficiencyState,
  type ComputeEfficiencyInput,
  type EfficiencyReason,
  type EfficiencyRuntimeState,
};

export class PowerController {
  private mode: EfficiencyMode;
  private onBattery = false;
  private powerSaver = false;
  private fullscreenGame = false;
  private windowFocused = true;
  private windowVisible = true;
  private blurTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private lastStateKey = '';
  private currentState: EfficiencyRuntimeState;
  private readonly listeners = new Set<(state: EfficiencyRuntimeState) => void>();

  private readonly boundOnBattery = () => {
    this.onBattery = true;
    this.emitIfChanged();
  };
  private readonly boundOnAc = () => {
    this.onBattery = false;
    this.powerSaver = false;
    this.emitIfChanged();
  };
  private readonly boundThermalOrSpeed = () => {
    this.emitIfChanged();
  };

  constructor(initialMode: EfficiencyMode = 'auto') {
    this.mode = initialMode;
    try {
      this.onBattery = powerMonitor.isOnBatteryPower();
    } catch {
      this.onBattery = false;
    }
    this.currentState = this.compute();
    this.lastStateKey = this.serialize(this.currentState);

    try {
      powerMonitor.on('on-battery', this.boundOnBattery);
      powerMonitor.on('on-ac', this.boundOnAc);
      powerMonitor.on('thermal-state-change', this.boundThermalOrSpeed);
      powerMonitor.on('speed-limit-change', this.boundThermalOrSpeed);
    } catch {
      // Ignore in restricted environments
    }
  }

  getState(): EfficiencyRuntimeState {
    return { ...this.currentState };
  }

  /**
   * True whenever the main window should suspend native Win32 Acrylic and submit 0 GPU frames
   * (either because Efficiency Mode is active OR because the window is unfocused/hidden/minimized).
   */
  shouldSuspendWindowEffects(): boolean {
    return this.currentState.active || !this.windowVisible || !this.windowFocused;
  }

  onChange(listener: (state: EfficiencyRuntimeState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setMode(mode: EfficiencyMode): EfficiencyRuntimeState {
    this.mode = mode;
    this.emitIfChanged();
    return this.getState();
  }

  setWindowVisibility(visible: boolean): void {
    this.windowVisible = Boolean(visible);
    if (!visible) {
      this.clearBlurTimer();
      this.windowFocused = false;
    }
    this.emitIfChanged();
  }

  setWindowFocus(focused: boolean): void {
    this.clearBlurTimer();
    if (focused) {
      this.windowFocused = true;
      this.fullscreenGame = false;
      this.emitIfChanged();
      return;
    }
    // Debounce blur by 250ms so clicking popovers/menus never flickers state and
    // avoid spawning any PowerShell/csc.exe probe during fullscreen Alt-Tab transitions.
    this.blurTimer = setTimeout(() => {
      this.blurTimer = null;
      if (this.disposed) return;
      this.windowFocused = false;
      this.emitIfChanged();
    }, 250);
  }

  setWindowFocusImmediate(focused: boolean): void {
    this.clearBlurTimer();
    this.windowFocused = Boolean(focused);
    if (focused) {
      this.fullscreenGame = false;
    }
    this.emitIfChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.clearBlurTimer();
    this.listeners.clear();
    try {
      powerMonitor.removeListener('on-battery', this.boundOnBattery);
      powerMonitor.removeListener('on-ac', this.boundOnAc);
      powerMonitor.removeListener('thermal-state-change', this.boundThermalOrSpeed);
      powerMonitor.removeListener('speed-limit-change', this.boundThermalOrSpeed);
    } catch {
      // Ignore cleanup errors
    }
  }

  private clearBlurTimer(): void {
    if (this.blurTimer !== null) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
  }

  private compute(): EfficiencyRuntimeState {
    return computeEfficiencyState({
      mode: this.mode,
      onBattery: this.onBattery,
      powerSaver: this.powerSaver,
      fullscreenGame: this.fullscreenGame,
      windowFocused: this.windowFocused,
      windowVisible: this.windowVisible,
    });
  }

  private serialize(s: EfficiencyRuntimeState): string {
    return `${s.mode}|${s.active}|${s.reason}|${s.onBattery}|${s.powerSaver}|${s.fullscreenGame}|${s.windowFocused}|${s.windowVisible}`;
  }

  private emitIfChanged(): void {
    const next = this.compute();
    const key = this.serialize(next);
    if (key === this.lastStateKey) return;
    this.lastStateKey = key;
    this.currentState = next;
    for (const listener of this.listeners) {
      try {
        listener(this.getState());
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}

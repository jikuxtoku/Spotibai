export interface SchedulerTaskOptions {
  /** Maximum execution rate in frames per second. Omit or pass 0 for native display refresh. */
  maxFps?: number;
  /** Keep executing when global scheduler is paused (e.g. direct user pointer drag while focused). */
  allowInLowPower?: boolean;
  /** Return `false` to auto-unregister when an animation finishes/settles. */
  onFrame: (now: number, dtMs: number) => boolean | void;
}

export interface AnimationSchedulerDeps {
  requestFrame?: (cb: (ts: number) => void) => number;
  cancelFrame?: (id: number) => void;
  now?: () => number;
}

interface InternalTask {
  id: string;
  minIntervalMs: number;
  allowInLowPower: boolean;
  onFrame: (now: number, dtMs: number) => boolean | void;
  lastRunAt: number;
}

/**
 * Single shared `requestAnimationFrame` coordinator.
 * - Cancels the underlying rAF loop immediately when 0 tasks remain or paused.
 * - Supports per-task FPS throttling (e.g. 30 FPS decorative water wave on 180 Hz displays).
 * - Injectable clock/rAF primitives make it deterministically unit-testable in Node.
 */
export class AnimationScheduler {
  private readonly tasks = new Map<string, InternalTask>();
  private readonly requestFrame: (cb: (ts: number) => void) => number;
  private readonly cancelFrame: (id: number) => void;
  private readonly now: () => number;

  private rafId: number | null = null;
  private paused = false;

  constructor(deps: AnimationSchedulerDeps = {}) {
    this.requestFrame =
      deps.requestFrame ??
      ((cb) =>
        typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame(cb)
          : 0);
    this.cancelFrame =
      deps.cancelFrame ??
      ((id) => {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
        }
      });
    this.now =
      deps.now ??
      (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  }

  register(id: string, options: SchedulerTaskOptions): () => void {
    const minIntervalMs =
      options.maxFps && Number.isFinite(options.maxFps) && options.maxFps > 0
        ? 1000 / options.maxFps
        : 0;

    this.tasks.set(id, {
      id,
      minIntervalMs,
      allowInLowPower: Boolean(options.allowInLowPower),
      onFrame: options.onFrame,
      lastRunAt: 0,
    });

    this.ensureLoop();

    return () => {
      this.unregister(id);
    };
  }

  unregister(id: string): void {
    this.tasks.delete(id);
    if (!this.hasRunnableTasks()) {
      this.stopLoop();
    }
  }

  setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (next === this.paused) return;
    this.paused = next;
    if (this.hasRunnableTasks()) {
      this.ensureLoop();
    } else {
      this.stopLoop();
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  getActiveCount(): number {
    return this.tasks.size;
  }

  isLoopRunning(): boolean {
    return this.rafId !== null;
  }

  clear(): void {
    this.tasks.clear();
    this.stopLoop();
  }

  private hasRunnableTasks(): boolean {
    if (this.tasks.size === 0) return false;
    if (!this.paused) return true;
    for (const task of this.tasks.values()) {
      if (task.allowInLowPower) return true;
    }
    return false;
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      this.cancelFrame(this.rafId);
      this.rafId = null;
    }
  }

  private ensureLoop(): void {
    if (this.rafId !== null || !this.hasRunnableTasks()) return;
    this.rafId = this.requestFrame(this.tick);
  }

  private readonly tick = (ts: number): void => {
    this.rafId = null;
    const now = Number.isFinite(ts) && ts > 0 ? ts : this.now();

    // Snapshot entries so tasks can safely register/unregister during dispatch
    const snapshot = Array.from(this.tasks.values());
    for (const task of snapshot) {
      if (!this.tasks.has(task.id)) continue;
      if (this.paused && !task.allowInLowPower) continue;

      if (task.lastRunAt > 0 && task.minIntervalMs > 0) {
        // Small 1ms tolerance avoids skipping alternating frames on 60/120/180 Hz clocks
        if (now - task.lastRunAt < task.minIntervalMs - 1) {
          continue;
        }
      }

      const dtMs = task.lastRunAt > 0 ? Math.min(100, Math.max(1, now - task.lastRunAt)) : 16.67;
      task.lastRunAt = now;

      try {
        const keep = task.onFrame(now, dtMs);
        if (keep === false) {
          this.tasks.delete(task.id);
        }
      } catch {
        this.tasks.delete(task.id);
      }
    }

    if (this.hasRunnableTasks()) {
      this.rafId = this.requestFrame(this.tick);
    }
  };
}

export const animationScheduler = new AnimationScheduler();

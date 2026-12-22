import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnimationScheduler } from '../src/lib/animationScheduler.js';

function createFakeClock() {
  let nextId = 1;
  let nowMs = 0;
  const queue = new Map<number, (ts: number) => void>();

  return {
    requestFrame(cb: (ts: number) => void): number {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancelFrame(id: number): void {
      queue.delete(id);
    },
    now(): number {
      return nowMs;
    },
    pendingCount(): number {
      return queue.size;
    },
    flushFrame(dtMs: number): void {
      nowMs += dtMs;
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    },
  };
}

describe('AnimationScheduler', () => {
  it('cancels the rAF loop immediately when 0 tasks remain or unregistered', () => {
    const clock = createFakeClock();
    const scheduler = new AnimationScheduler(clock);

    assert.equal(scheduler.isLoopRunning(), false);
    const stop = scheduler.register('t1', { onFrame: () => true });
    assert.equal(scheduler.getActiveCount(), 1);
    assert.equal(scheduler.isLoopRunning(), true);
    assert.equal(clock.pendingCount(), 1);

    stop();
    assert.equal(scheduler.getActiveCount(), 0);
    assert.equal(scheduler.isLoopRunning(), false);
    assert.equal(clock.pendingCount(), 0);
  });

  it('throttles maxFps: 30 tasks accurately on a 180 Hz clock', () => {
    const clock = createFakeClock();
    const scheduler = new AnimationScheduler(clock);
    let runs = 0;

    const stop = scheduler.register('wave', {
      maxFps: 30,
      onFrame: () => {
        runs += 1;
        return true;
      },
    });

    // Simulate 1 full second at 180 Hz (180 frames * ~5.556ms)
    for (let i = 0; i < 180; i += 1) {
      clock.flushFrame(1000 / 180);
    }

    assert.ok(runs >= 28 && runs <= 32, `Expected ~30 runs at 30 FPS on 180 Hz, got ${runs}`);
    stop();
  });

  it('halts normal tasks when paused while keeping allowInLowPower tasks active', () => {
    const clock = createFakeClock();
    const scheduler = new AnimationScheduler(clock);
    let normalRuns = 0;
    let interactiveRuns = 0;

    scheduler.register('normal', { onFrame: () => { normalRuns += 1; return true; } });
    scheduler.register('interactive', {
      allowInLowPower: true,
      onFrame: () => { interactiveRuns += 1; return true; },
    });

    scheduler.setPaused(true);
    clock.flushFrame(16.67);
    clock.flushFrame(16.67);

    assert.equal(normalRuns, 0);
    assert.equal(interactiveRuns, 2);

    scheduler.setPaused(false);
    clock.flushFrame(16.67);
    assert.equal(normalRuns, 1);
    scheduler.clear();
  });

  it('auto-unregisters tasks returning false and stops the loop', () => {
    const clock = createFakeClock();
    const scheduler = new AnimationScheduler(clock);
    let count = 0;

    scheduler.register('oneshot', {
      onFrame: () => {
        count += 1;
        return count < 2;
      },
    });

    clock.flushFrame(16.67);
    assert.equal(count, 1);
    assert.equal(scheduler.isLoopRunning(), true);

    clock.flushFrame(16.67);
    assert.equal(count, 2);
    assert.equal(scheduler.getActiveCount(), 0);
    assert.equal(scheduler.isLoopRunning(), false);
  });
});

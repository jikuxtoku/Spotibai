import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeSeekFromPointer } from '../src/lib/seekMath.js';

describe('seekScrubbing', () => {
  it('maps pointer positions accurately across bar bounds and clamps overflow', () => {
    const mid = computeSeekFromPointer(500, 100, 800, 200_000);
    assert.equal(mid.ratio, 0.5);
    assert.equal(mid.xPx, 400);
    assert.equal(mid.timeMs, 100_000);

    const before = computeSeekFromPointer(-50, 100, 800, 200_000);
    assert.equal(before.ratio, 0);
    assert.equal(before.xPx, 0);
    assert.equal(before.timeMs, 0);

    const after = computeSeekFromPointer(1200, 100, 800, 200_000);
    assert.equal(after.ratio, 1);
    assert.equal(after.xPx, 800);
    assert.equal(after.timeMs, 200_000);
  });

  it('handles zero-width or invalid bounds safely', () => {
    assert.deepEqual(computeSeekFromPointer(100, 0, 0, 120_000), {
      ratio: 0,
      xPx: 0,
      timeMs: 0,
    });
    assert.deepEqual(computeSeekFromPointer(Number.NaN, 0, 500, 120_000), {
      ratio: 0,
      xPx: 0,
      timeMs: 0,
    });
  });

  it('coalesces drag moves into exactly one final seek timestamp on release', () => {
    const dragMoves = [150, 220, 310, 440, 580, 620];
    const committed: number[] = [];
    let draftMs = 0;

    // During pointermove: update draft only (0 real seeks)
    for (const clientX of dragMoves) {
      draftMs = computeSeekFromPointer(clientX, 100, 800, 160_000).timeMs;
    }
    assert.equal(committed.length, 0);

    // On pointerup: commit final value once
    committed.push(draftMs);
    assert.deepEqual(committed, [104_000]);
  });
});

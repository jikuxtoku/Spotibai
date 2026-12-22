import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isEqFlat,
  isTimeInBufferedRanges,
  shouldBypassPitchWorklet,
} from '../src/lib/localAudioEngine.js';

describe('audioEnginePerf helpers', () => {
  it('detects flat vs non-flat 15-band EQ states accurately', () => {
    assert.equal(isEqFlat([]), true);
    assert.equal(
      isEqFlat([
        { gain: 0 },
        { gain: 0.02 },
        { gain: -0.04 },
      ]),
      true,
    );
    assert.equal(
      isEqFlat([
        { gain: 0 },
        { gain: 1.5 },
        { gain: 0 },
      ]),
      false,
    );
    assert.equal(isEqFlat([{ gain: -0.5 }]), false);
  });

  it('bypasses pitch shifter worklet when pitch is neutral or linked to speed', () => {
    assert.equal(shouldBypassPitchWorklet({ pitchSemitones: 0, linkSpeedToPitch: false }), true);
    assert.equal(shouldBypassPitchWorklet({ pitchSemitones: 0.02, linkSpeedToPitch: false }), true);
    assert.equal(shouldBypassPitchWorklet({ pitchSemitones: 3, linkSpeedToPitch: true }), true);
    assert.equal(shouldBypassPitchWorklet({ pitchSemitones: 2, linkSpeedToPitch: false }), false);
    assert.equal(shouldBypassPitchWorklet({ pitchSemitones: -1.5, linkSpeedToPitch: false }), false);
  });

  it('matches buffered ranges with small tolerance and rejects out-of-range seeks', () => {
    const ranges: Array<[number, number]> = [
      [0, 32.5],
      [120, 165],
    ];
    assert.equal(isTimeInBufferedRanges(ranges, 0), true);
    assert.equal(isTimeInBufferedRanges(ranges, 15), true);
    assert.equal(isTimeInBufferedRanges(ranges, 32.52), true);
    assert.equal(isTimeInBufferedRanges(ranges, 60), false);
    assert.equal(isTimeInBufferedRanges(ranges, 145), true);
    assert.equal(isTimeInBufferedRanges(ranges, -5), false);
    assert.equal(isTimeInBufferedRanges([], 10), false);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Track } from '@kaijin-re-zero/shared';
import {
  createInitialMachineState,
  deriveLegacyPlaybackFlags,
  shouldAccumulateListeningTime,
  transitionPlayerMachine,
} from '../src/lib/playerStateMachine.js';

const SAMPLE_TRACK: Track = {
  encoded: 'encoded-track-1',
  identifier: 'track-1',
  title: 'Night Drive',
  author: 'Synth Artist',
  durationMs: 240_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://example.com/track-1',
  artworkUrl: null,
  source: 'youtube',
  localPath: null,
};

describe('playerStateMachine', () => {
  it('transitions cleanly through idle -> loading -> buffering -> playing <-> paused -> ended', () => {
    let s = createInitialMachineState();
    assert.equal(s.status, 'idle');
    assert.equal(shouldAccumulateListeningTime(s), false);

    s = transitionPlayerMachine(s, { type: 'LOAD_TRACK', track: SAMPLE_TRACK, sessionId: 1 });
    assert.equal(s.status, 'loading');
    assert.equal(s.isBuffering, true);
    assert.equal(shouldAccumulateListeningTime(s), false);

    s = transitionPlayerMachine(s, { type: 'BUFFERING_START', sessionId: 1 });
    assert.equal(s.status, 'buffering');
    assert.equal(s.isBuffering, true);
    assert.equal(shouldAccumulateListeningTime(s), false);

    s = transitionPlayerMachine(s, { type: 'PLAYING', sessionId: 1 });
    assert.equal(s.status, 'playing');
    assert.equal(s.isBuffering, false);
    assert.equal(shouldAccumulateListeningTime(s), true);

    s = transitionPlayerMachine(s, { type: 'PAUSE', sessionId: 1 });
    assert.equal(s.status, 'paused');
    assert.equal(shouldAccumulateListeningTime(s), false);

    s = transitionPlayerMachine(s, { type: 'RESUME', sessionId: 1 });
    assert.equal(s.status, 'playing');
    assert.equal(shouldAccumulateListeningTime(s), true);

    s = transitionPlayerMachine(s, { type: 'ENDED', sessionId: 1 });
    assert.equal(s.status, 'ended');
    assert.equal(shouldAccumulateListeningTime(s), false);
  });

  it('ignores stale sessionId events from superseded tracks', () => {
    let s = createInitialMachineState();
    s = transitionPlayerMachine(s, { type: 'LOAD_TRACK', track: SAMPLE_TRACK, sessionId: 2 });
    s = transitionPlayerMachine(s, { type: 'PLAYING', sessionId: 2 });

    const afterStaleTime = transitionPlayerMachine(s, {
      type: 'TIME_UPDATE',
      positionMs: 99_000,
      sessionId: 1,
    });
    assert.equal(afterStaleTime.positionMs, 0);

    const afterStaleBuffer = transitionPlayerMachine(s, { type: 'BUFFERING_START', sessionId: 1 });
    assert.equal(afterStaleBuffer.status, 'playing');

    const afterStaleEnd = transitionPlayerMachine(s, { type: 'ENDED', sessionId: 1 });
    assert.equal(afterStaleEnd.status, 'playing');

    const afterStaleErr = transitionPlayerMachine(s, {
      type: 'ERROR',
      sessionId: 1,
      message: 'stale pipeline error',
    });
    assert.equal(afterStaleErr.status, 'playing');
    assert.equal(afterStaleErr.errorMessage, null);
  });

  it('loads into paused state at clamped timestamp via LOAD_PAUSED_AT without auto-playing', () => {
    let s = createInitialMachineState();
    s = transitionPlayerMachine(s, {
      type: 'LOAD_PAUSED_AT',
      track: SAMPLE_TRACK,
      positionMs: 83_000,
      sessionId: 5,
    });
    assert.equal(s.status, 'paused');
    assert.equal(s.positionMs, 83_000);
    assert.equal(s.isBuffering, false);
    assert.equal(shouldAccumulateListeningTime(s), false);

    const flags = deriveLegacyPlaybackFlags(s);
    assert.equal(flags.paused, true);
    assert.equal(flags.buffering, false);

    // Clamps overflow timestamp to durationMs
    const clamped = transitionPlayerMachine(s, {
      type: 'LOAD_PAUSED_AT',
      track: SAMPLE_TRACK,
      positionMs: 999_999,
      sessionId: 6,
    });
    assert.equal(clamped.positionMs, 240_000);
  });

  it('transitions to error state and recovers cleanly on next LOAD_TRACK', () => {
    let s = createInitialMachineState();
    s = transitionPlayerMachine(s, { type: 'LOAD_TRACK', track: SAMPLE_TRACK, sessionId: 3 });
    s = transitionPlayerMachine(s, {
      type: 'ERROR',
      sessionId: 3,
      message: 'Stream failed after retries',
    });
    assert.equal(s.status, 'error');
    assert.equal(s.errorMessage, 'Stream failed after retries');
    assert.equal(shouldAccumulateListeningTime(s), false);

    s = transitionPlayerMachine(s, { type: 'LOAD_TRACK', track: SAMPLE_TRACK, sessionId: 4 });
    assert.equal(s.status, 'loading');
    assert.equal(s.errorMessage, null);
    assert.equal(s.isBuffering, true);
  });

  it('clears stale isStream/LIVE flag and unlocks seeking when TIME_UPDATE reports finite duration', () => {
    const staleLiveTrack = {
      ...SAMPLE_TRACK,
      durationMs: 0,
      isStream: true,
      isSeekable: false,
    };
    let s = createInitialMachineState();
    s = transitionPlayerMachine(s, { type: 'LOAD_TRACK', track: staleLiveTrack, sessionId: 9 });
    assert.equal(s.currentTrack?.isStream, true);
    assert.equal(s.currentTrack?.isSeekable, false);

    s = transitionPlayerMachine(s, {
      type: 'TIME_UPDATE',
      positionMs: 1_200,
      durationMs: 217_000,
      sessionId: 9,
    });
    assert.equal(s.durationMs, 217_000);
    assert.equal(s.currentTrack?.durationMs, 217_000);
    assert.equal(s.currentTrack?.isStream, false);
    assert.equal(s.currentTrack?.isSeekable, true);
  });
});

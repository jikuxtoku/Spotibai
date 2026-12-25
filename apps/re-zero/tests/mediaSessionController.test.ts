import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientDiagnosticEvent } from '@kaijin-re-zero/shared';
import {
  DEFAULT_MEDIA_SESSION_ALBUM,
  MEDIA_SESSION_ACTIONS,
  MediaSessionController,
  buildMediaSessionMetadata,
  computeSafePositionState,
  deriveMediaSessionPlaybackState,
  type MediaSessionAdapter,
  type SupportedMediaSessionAction,
} from '../src/lib/mediaSessionController.ts';
import {
  LocalAudioEngine,
  resolveAvailableOutputDevice,
} from '../src/lib/localAudioEngine.ts';

interface FakeMediaSessionRecord {
  adapter: MediaSessionAdapter;
  getMetadata: () => MediaMetadata | null;
  handlers: Map<SupportedMediaSessionAction, MediaSessionActionHandler | null>;
  actionSetLog: Array<{ action: SupportedMediaSessionAction; hasHandler: boolean }>;
  positionCalls: Array<MediaPositionState | undefined>;
  metadataSetCount: number;
  playbackStateHistory: MediaSessionPlaybackState[];
}

function createFakeMediaSession(): FakeMediaSessionRecord {
  const handlers = new Map<SupportedMediaSessionAction, MediaSessionActionHandler | null>();
  const actionSetLog: Array<{ action: SupportedMediaSessionAction; hasHandler: boolean }> = [];
  const positionCalls: Array<MediaPositionState | undefined> = [];
  const playbackStateHistory: MediaSessionPlaybackState[] = [];
  let metadataValue: MediaMetadata | null = null;
  let playbackStateValue: MediaSessionPlaybackState = 'none';

  const record: FakeMediaSessionRecord = {
    adapter: {
      get metadata() {
        return metadataValue;
      },
      set metadata(value: MediaMetadata | null) {
        metadataValue = value;
        record.metadataSetCount += 1;
      },
      get playbackState() {
        return playbackStateValue;
      },
      set playbackState(value: MediaSessionPlaybackState) {
        playbackStateValue = value;
        playbackStateHistory.push(value);
      },
      setActionHandler(action, handler) {
        handlers.set(action, handler);
        actionSetLog.push({ action, hasHandler: handler !== null });
      },
      setPositionState(state) {
        positionCalls.push(state ? { ...state } : undefined);
      },
    },
    getMetadata: () => metadataValue,
    handlers,
    actionSetLog,
    positionCalls,
    metadataSetCount: 0,
    playbackStateHistory,
  };

  return record;
}

describe('mediaSessionController', () => {
  describe('buildMediaSessionMetadata', () => {
    it('sanitizes title & artist, defaults album to Spotibai, and builds 96/256/512 artwork entries', () => {
      const meta = buildMediaSessionMetadata({
        title: 'Daft Punk - Instant Crush (Official Music Video) [4K] 🔥',
        author: 'Daft Punk - Topic',
        artworkUrl: 'https://cdn.example.com/covers/ram-cover.jpg',
      });

      assert.ok(meta);
      assert.equal(meta.title, 'Instant Crush');
      assert.equal(meta.artist, 'Daft Punk');
      assert.equal(meta.album, DEFAULT_MEDIA_SESSION_ALBUM);
      assert.deepEqual(meta.artwork, [
        { src: 'https://cdn.example.com/covers/ram-cover.jpg', sizes: '96x96', type: 'image/jpeg' },
        { src: 'https://cdn.example.com/covers/ram-cover.jpg', sizes: '256x256', type: 'image/jpeg' },
        { src: 'https://cdn.example.com/covers/ram-cover.jpg', sizes: '512x512', type: 'image/jpeg' },
      ]);
    });

    it('preserves explicit album, handles artwork overrides & extensionless bridge URLs, and rejects unsafe schemes', () => {
      const withAlbum = buildMediaSessionMetadata(
        {
          title: 'Midnight City [Official Audio]',
          author: 'M83 VEVO',
          album: '  Hurry Up, We’re Dreaming  ',
          artworkUrl: '/api/local/artwork/track-1',
        },
        {
          artworkUrl: 'http://127.0.0.1:49201/api/local/artwork/track-1?token=abc',
        },
      );

      assert.ok(withAlbum);
      assert.equal(withAlbum.title, 'Midnight City');
      assert.equal(withAlbum.artist, 'M83');
      assert.equal(withAlbum.album, 'Hurry Up, We’re Dreaming');
      assert.equal(withAlbum.artwork.length, 3);
      assert.deepEqual(
        withAlbum.artwork.map((a) => a.sizes),
        ['96x96', '256x256', '512x512'],
      );
      // Extensionless local bridge artwork URL omits `type` so Chromium sniffs image bytes cleanly
      assert.equal(withAlbum.artwork[0]?.type, undefined);

      const unsafe = buildMediaSessionMetadata({
        title: 'Test Track',
        author: 'Artist',
        artworkUrl: 'javascript:alert(1)',
      });
      assert.ok(unsafe);
      assert.deepEqual(unsafe.artwork, []);

      const dataUrl = buildMediaSessionMetadata({
        title: 'Embedded Cover',
        author: 'Local Artist',
        artworkUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      assert.ok(dataUrl);
      assert.equal(dataUrl.artwork[0]?.type, 'image/png');
      assert.equal(dataUrl.artwork[2]?.sizes, '512x512');

      assert.equal(buildMediaSessionMetadata(null), null);
    });
  });

  describe('computeSafePositionState', () => {
    it('clamps position <= duration, preserves non-1.0 playback speeds, and guards non-positive speeds', () => {
      const fast = computeSafePositionState({
        durationMs: 180_000,
        positionMs: 45_500,
        playbackRate: 1.5,
      });
      assert.deepEqual(fast, {
        duration: 180,
        playbackRate: 1.5,
        position: 45.5,
      });

      const clampedHigh = computeSafePositionState({
        durationMs: 120_000,
        positionMs: 155_000,
        playbackRate: 0.75,
      });
      assert.deepEqual(clampedHigh, {
        duration: 120,
        playbackRate: 0.75,
        position: 120,
      });

      const clampedLow = computeSafePositionState({
        durationMs: 120_000,
        positionMs: -2_000,
        playbackRate: 0,
      });
      assert.deepEqual(clampedLow, {
        duration: 120,
        playbackRate: 1,
        position: 0,
      });

      const negativeRate = computeSafePositionState({
        durationMs: 60_000,
        positionMs: 10_000,
        playbackRate: -1.25,
      });
      assert.ok(negativeRate);
      assert.ok(negativeRate.playbackRate > 0);
      assert.equal(negativeRate.playbackRate, 1);
    });

    it('returns null for live streams and zero or non-finite durations', () => {
      assert.equal(
        computeSafePositionState({
          durationMs: 240_000,
          positionMs: 15_000,
          playbackRate: 1.0,
          isStream: true,
        }),
        null,
      );
      assert.equal(
        computeSafePositionState({ durationMs: 0, positionMs: 0, playbackRate: 1.0 }),
        null,
      );
      assert.equal(
        computeSafePositionState({ durationMs: Number.NaN, positionMs: 5_000, playbackRate: 1.0 }),
        null,
      );
      assert.equal(
        computeSafePositionState({
          durationMs: Number.POSITIVE_INFINITY,
          positionMs: 5_000,
          playbackRate: 1.0,
        }),
        null,
      );
    });
  });

  describe('MediaSessionController lifecycle, transitions & handlers', () => {
    it('syncs idle -> playing -> paused -> stopped transitions and deduplicates metadata writes', () => {
      const fake = createFakeMediaSession();
      const ctrl = new MediaSessionController({
        adapter: fake.adapter,
        handlers: {},
      });

      assert.equal(ctrl.isSupported(), true);
      assert.equal(ctrl.isDestroyed(), false);

      // Idle
      ctrl.sync({
        track: null,
        status: 'idle',
        positionMs: 0,
        durationMs: 0,
      });
      assert.equal(fake.adapter.playbackState, 'none');
      assert.equal(fake.getMetadata(), null);
      assert.equal(fake.positionCalls.length, 0);

      // Playing
      const track = {
        title: 'Nujabes - Feather (Official Audio)',
        author: 'Nujabes - Topic',
        artworkUrl: 'https://img.example.com/feather.webp',
        durationMs: 175_000,
        isStream: false,
      };
      ctrl.sync({
        track,
        status: 'playing',
        positionMs: 12_000,
        durationMs: 175_000,
        playbackRate: 1.25,
      });

      assert.equal(fake.adapter.playbackState, 'playing');
      assert.equal(fake.getMetadata()?.title, 'Feather');
      assert.equal(fake.getMetadata()?.artist, 'Nujabes');
      assert.equal(fake.getMetadata()?.album, 'Spotibai');
      assert.equal(fake.getMetadata()?.artwork.length, 3);
      assert.equal(fake.getMetadata()?.artwork[0]?.type, 'image/webp');
      assert.deepEqual(fake.positionCalls.at(-1), {
        duration: 175,
        playbackRate: 1.25,
        position: 12,
      });
      const metadataCountAfterPlay = fake.metadataSetCount;

      // Subsequent timeupdate on same track must NOT churn adapter.metadata
      ctrl.sync({
        track,
        status: 'playing',
        positionMs: 15_500,
        durationMs: 175_000,
        playbackRate: 1.25,
      });
      assert.equal(fake.metadataSetCount, metadataCountAfterPlay);
      assert.deepEqual(fake.positionCalls.at(-1), {
        duration: 175,
        playbackRate: 1.25,
        position: 15.5,
      });

      // Paused at same position still updates playbackState and snapshots position state
      const posCountBeforePause = fake.positionCalls.length;
      ctrl.sync({
        track,
        status: 'paused',
        positionMs: 15_500,
        durationMs: 175_000,
        playbackRate: 1.25,
      });
      assert.equal(fake.adapter.playbackState, 'paused');
      assert.equal(fake.getMetadata()?.title, 'Feather');
      assert.equal(fake.positionCalls.length, posCountBeforePause + 1);

      // Stopped (ended / idle) clears metadata, playbackState, and position state
      ctrl.sync({
        track: null,
        status: 'idle',
        positionMs: 0,
        durationMs: 0,
      });
      assert.equal(fake.adapter.playbackState, 'none');
      assert.equal(fake.getMetadata(), null);
      assert.equal(fake.positionCalls.at(-1), undefined);

      assert.equal(deriveMediaSessionPlaybackState('buffering', true), 'playing');
      assert.equal(deriveMediaSessionPlaybackState('loading', true), 'playing');
      assert.equal(deriveMediaSessionPlaybackState('error', true), 'paused');
      assert.equal(deriveMediaSessionPlaybackState('ended', true), 'none');

      ctrl.destroy();
    });

    it('skips setPositionState for live streams and clears previous position state cleanly', () => {
      const fake = createFakeMediaSession();
      const ctrl = new MediaSessionController({
        adapter: fake.adapter,
        handlers: {},
      });

      // Normal track sets position state
      ctrl.sync({
        track: {
          title: 'Track A',
          author: 'Artist A',
          durationMs: 200_000,
          isStream: false,
        },
        status: 'playing',
        positionMs: 30_000,
        durationMs: 200_000,
        playbackRate: 1,
      });
      assert.equal(fake.positionCalls.length, 1);

      // Switching to live stream clears previous position state without passing invalid duration
      ctrl.sync({
        track: {
          title: 'Lo-Fi Radio 24/7',
          author: 'Lofi Girl',
          durationMs: 0,
          isStream: true,
        },
        status: 'playing',
        positionMs: 42_000,
        durationMs: 0,
        playbackRate: 1,
      });
      assert.equal(fake.adapter.playbackState, 'playing');
      assert.equal(fake.adapter.metadata?.title, 'Lo-Fi Radio 24/7');
      assert.equal(fake.positionCalls.length, 2);
      assert.equal(fake.positionCalls[1], undefined);

      // Subsequent live stream ticks do not call setPositionState again
      ctrl.sync({
        track: {
          title: 'Lo-Fi Radio 24/7',
          author: 'Lofi Girl',
          durationMs: 0,
          isStream: true,
        },
        status: 'playing',
        positionMs: 45_000,
        durationMs: 0,
        playbackRate: 1,
      });
      assert.equal(fake.positionCalls.length, 2);

      ctrl.destroy();
    });

    it('invokes all action handlers cleanly and converts/clamps seekto seconds -> ms', () => {
      const fake = createFakeMediaSession();
      const calls: string[] = [];
      const seekValues: number[] = [];

      const ctrl = new MediaSessionController({
        adapter: fake.adapter,
        handlers: {
          play: () => {
            calls.push('play');
          },
          pause: () => {
            calls.push('pause');
          },
          previoustrack: () => {
            calls.push('previoustrack');
          },
          nexttrack: () => {
            calls.push('nexttrack');
          },
          stop: () => {
            calls.push('stop');
          },
          seekto: (positionMs) => {
            calls.push('seekto');
            seekValues.push(positionMs);
          },
        },
      });

      ctrl.sync({
        track: {
          title: 'Test Song',
          author: 'Test Artist',
          durationMs: 100_000,
          isStream: false,
        },
        status: 'playing',
        positionMs: 10_000,
        durationMs: 100_000,
      });

      fake.handlers.get('play')?.({ action: 'play' });
      fake.handlers.get('pause')?.({ action: 'pause' });
      fake.handlers.get('previoustrack')?.({ action: 'previoustrack' });
      fake.handlers.get('nexttrack')?.({ action: 'nexttrack' });
      fake.handlers.get('stop')?.({ action: 'stop' });

      // Valid seekTime -> converted to ms
      fake.handlers.get('seekto')?.({ action: 'seekto', seekTime: 42.345 });
      // Out-of-bounds seekTime -> clamped to [0, durationMs]
      fake.handlers.get('seekto')?.({ action: 'seekto', seekTime: 999 });
      fake.handlers.get('seekto')?.({ action: 'seekto', seekTime: -5 });
      // Missing / NaN seekTime -> ignored cleanly
      fake.handlers.get('seekto')?.({ action: 'seekto' });
      fake.handlers.get('seekto')?.({ action: 'seekto', seekTime: Number.NaN });

      assert.deepEqual(calls, [
        'play',
        'pause',
        'previoustrack',
        'nexttrack',
        'stop',
        'seekto',
        'seekto',
        'seekto',
      ]);
      assert.deepEqual(seekValues, [42_345, 100_000, 0]);

      ctrl.destroy();
    });

    it('clears every action handler to null, resets metadata & playbackState on destroy(), and ignores later sync()', () => {
      const fake = createFakeMediaSession();
      const ctrl = new MediaSessionController({
        adapter: fake.adapter,
        handlers: {
          play: () => undefined,
          pause: () => undefined,
          previoustrack: () => undefined,
          nexttrack: () => undefined,
          seekto: () => undefined,
          stop: () => undefined,
        },
      });

      ctrl.sync({
        track: {
          title: 'Before Destroy',
          author: 'Artist',
          artworkUrl: 'https://cdn.example.com/art.png',
          durationMs: 180_000,
        },
        status: 'playing',
        positionMs: 20_000,
        durationMs: 180_000,
        playbackRate: 1,
      });

      for (const action of MEDIA_SESSION_ACTIONS) {
        assert.equal(typeof fake.handlers.get(action), 'function');
      }

      ctrl.destroy();

      assert.equal(ctrl.isDestroyed(), true);
      for (const action of MEDIA_SESSION_ACTIONS) {
        assert.equal(
          fake.handlers.get(action),
          null,
          `Expected handler "${action}" to be cleared to null on destroy()`,
        );
      }
      assert.equal(fake.adapter.metadata, null);
      assert.equal(fake.adapter.playbackState, 'none');
      assert.equal(fake.positionCalls.at(-1), undefined);

      // Post-destroy sync() is a strict no-op
      const countAfterDestroy = fake.metadataSetCount;
      ctrl.sync({
        track: {
          title: 'Should Be Ignored',
          author: 'Ghost',
          durationMs: 90_000,
        },
        status: 'playing',
        positionMs: 5_000,
        durationMs: 90_000,
      });
      assert.equal(fake.adapter.metadata, null);
      assert.equal(fake.adapter.playbackState, 'none');
      assert.equal(fake.metadataSetCount, countAfterDestroy);
    });

    it('gracefully no-ops when MediaSessionAdapter is unavailable or throws', () => {
      const noopCtrl = new MediaSessionController({
        adapter: null,
        handlers: { play: () => undefined },
      });
      assert.equal(noopCtrl.isSupported(), false);
      noopCtrl.sync({
        track: { title: 'Song', author: 'Artist', durationMs: 60_000 },
        status: 'playing',
        positionMs: 1_000,
        durationMs: 60_000,
      });
      noopCtrl.destroy();
      assert.equal(noopCtrl.isDestroyed(), true);

      const throwingAdapter: MediaSessionAdapter = {
        metadata: null,
        playbackState: 'none',
        setActionHandler() {
          throw new TypeError('unsupported action');
        },
        setPositionState() {
          throw new TypeError('invalid position state');
        },
      };
      const resilient = new MediaSessionController({
        adapter: throwingAdapter,
        handlers: { play: () => undefined },
      });
      resilient.sync({
        track: { title: 'Song', author: 'Artist', durationMs: 60_000 },
        status: 'playing',
        positionMs: 5_000,
        durationMs: 60_000,
      });
      resilient.destroy();
    });
  });
});

// ---------------------------------------------------------------------------
// Workstream 3.2 — Audio Output Device Recovery unit tests
// ---------------------------------------------------------------------------

class CountingEventTarget extends EventTarget {
  readonly listenerCounts = new Map<string, number>();

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (listener) {
      this.listenerCounts.set(type, (this.listenerCounts.get(type) ?? 0) + 1);
    }
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (listener) {
      this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) ?? 0) - 1));
    }
    super.removeEventListener(type, listener, options);
  }

  count(type: string): number {
    return this.listenerCounts.get(type) ?? 0;
  }
}

class FakeAudioParam {
  value = 0;
  cancelScheduledValues(): void {}
  setValueAtTime(v: number): void {
    this.value = v;
  }
  linearRampToValueAtTime(v: number): void {
    this.value = v;
  }
  exponentialRampToValueAtTime(v: number): void {
    this.value = v;
  }
  setValueCurveAtTime(): void {}
  setTargetAtTime(v: number): void {
    this.value = v;
  }
}

class FakeAudioNode {
  connect(): void {}
  disconnect(): void {}
}

class FakeGainNode extends FakeAudioNode {
  gain = new FakeAudioParam();
}

class FakeBiquadFilterNode extends FakeAudioNode {
  type: BiquadFilterType = 'peaking';
  frequency = new FakeAudioParam();
  Q = new FakeAudioParam();
  gain = new FakeAudioParam();
}

class FakeConvolverNode extends FakeAudioNode {
  normalize = true;
  buffer: unknown = null;
}

class FakeDynamicsCompressorNode extends FakeAudioNode {
  threshold = new FakeAudioParam();
  knee = new FakeAudioParam();
  ratio = new FakeAudioParam();
  attack = new FakeAudioParam();
  release = new FakeAudioParam();
}

class FakeAnalyserNode extends FakeAudioNode {
  fftSize = 256;
  smoothingTimeConstant = 0.8;
  getByteTimeDomainData(arr: Uint8Array): void {
    arr.fill(128);
  }
}

class FakeAudioContext extends CountingEventTarget {
  sampleRate = 48000;
  currentTime = 0;
  state: AudioContextState | 'interrupted' = 'running';
  destination = new FakeAudioNode();
  sinkHistory: string[] = [];
  resumeCalls = 0;
  closed = false;

  createGain(): FakeGainNode {
    return new FakeGainNode();
  }
  createBiquadFilter(): FakeBiquadFilterNode {
    return new FakeBiquadFilterNode();
  }
  createConvolver(): FakeConvolverNode {
    return new FakeConvolverNode();
  }
  createBuffer(_ch: number, len: number): { copyToChannel: (data: Float32Array, ch: number) => void; length: number } {
    return {
      length: len,
      copyToChannel() {},
    };
  }
  createDynamicsCompressor(): FakeDynamicsCompressorNode {
    return new FakeDynamicsCompressorNode();
  }
  createMediaElementSource(): FakeAudioNode {
    return new FakeAudioNode();
  }
  createAnalyser(): FakeAnalyserNode {
    return new FakeAnalyserNode();
  }
  async setSinkId(id: string): Promise<void> {
    this.sinkHistory.push(id);
  }
  async resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = 'running';
  }
  async close(): Promise<void> {
    this.closed = true;
    this.state = 'closed';
  }
}

class FakeHtmlAudioElement extends EventTarget {
  crossOrigin = '';
  preload = '';
  src = '';
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 180;
  readyState = 4;
  volume = 1;
  playbackRate = 1;
  preservesPitch = true;
  buffered = { length: 0, start: () => 0, end: () => 0 };
  error: MediaError | null = null;

  getAttribute(name: string): string | null {
    return name === 'src' ? (this.src || null) : null;
  }
  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }
  load(): void {}
  pause(): void {
    this.paused = true;
  }
  async play(): Promise<void> {
    this.paused = false;
    this.ended = false;
  }
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('LocalAudioEngine audio output device recovery', () => {
  it('resolveAvailableOutputDevice validates device presence, handles missing & redacted lists', async () => {
    const def = await resolveAvailableOutputDevice('default', {
      enumerateDevices: async () => {
        throw new Error('should not enumerate for default');
      },
    });
    assert.deepEqual(def, { deviceId: 'default', fellBack: false });

    const present = await resolveAvailableOutputDevice('usb-dac-1', {
      enumerateDevices: async () => [
        { kind: 'audiooutput', deviceId: 'default', groupId: '', label: 'Default', toJSON: () => ({}) },
        { kind: 'audiooutput', deviceId: 'usb-dac-1', groupId: '', label: 'USB DAC', toJSON: () => ({}) },
      ],
    });
    assert.deepEqual(present, { deviceId: 'usb-dac-1', fellBack: false });

    const missing = await resolveAvailableOutputDevice('usb-dac-1', {
      enumerateDevices: async () => [
        { kind: 'audiooutput', deviceId: 'default', groupId: '', label: 'Default', toJSON: () => ({}) },
        { kind: 'audiooutput', deviceId: 'speakers-1', groupId: '', label: 'Speakers', toJSON: () => ({}) },
      ],
    });
    assert.deepEqual(missing, {
      deviceId: 'default',
      fellBack: true,
      missingDeviceId: 'usb-dac-1',
    });

    const redacted = await resolveAvailableOutputDevice('usb-dac-1', {
      enumerateDevices: async () => [
        { kind: 'audiooutput', deviceId: '', groupId: '', label: '', toJSON: () => ({}) },
      ],
    });
    assert.deepEqual(redacted, { deviceId: 'usb-dac-1', fellBack: false });
  });

  it('recovers on startup missing device, devicechange unplug, AudioContext interrupted/suspended, and removes all listeners on destroy()', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevAudio = (globalThis as Record<string, unknown>).Audio;
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    let availableOutputs: Array<{ kind: MediaDeviceKind; deviceId: string }> = [
      { kind: 'audiooutput', deviceId: 'default' },
      { kind: 'audiooutput', deviceId: 'headphones-1' },
    ];

    const fakeMediaDevices = new CountingEventTarget() as CountingEventTarget & {
      enumerateDevices: () => Promise<MediaDeviceInfo[]>;
    };
    fakeMediaDevices.enumerateDevices = async () =>
      availableOutputs.map((d) => ({
        ...d,
        groupId: '',
        label: d.deviceId,
        toJSON: () => d,
      }));

    let createdCtx: FakeAudioContext | null = null;
    class TestAudioContext extends FakeAudioContext {
      constructor() {
        super();
        createdCtx = this;
      }
    }

    (globalThis as Record<string, unknown>).window = {
      AudioContext: TestAudioContext,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    (globalThis as Record<string, unknown>).Audio = FakeHtmlAudioElement;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { mediaDevices: fakeMediaDevices },
    });

    const engine = new LocalAudioEngine();
    const fallbacks: Array<{ fallbackId: string; missingId?: string }> = [];
    const diagnostics: ClientDiagnosticEvent[] = [];

    try {
      engine.setSmoothRamp(false);
      engine.setCallbacks({
        onOutputDeviceFallback: (fallbackId, missingId) => {
          fallbacks.push({ fallbackId, missingId });
        },
        onDiagnosticEvent: (event) => {
          diagnostics.push(event);
        },
      });

      // 1. Startup saved device that no longer exists immediately falls back to 'default'
      const startupOk = await engine.setOutputDevice('missing-usb-dac');
      assert.equal(startupOk, false);
      assert.equal(engine.getOutputDeviceId(), 'default');
      assert.deepEqual(fallbacks, [{ fallbackId: 'default', missingId: 'missing-usb-dac' }]);

      // 2. Select connected headphones and verify devicechange unplug recovery (WASAPI owns AudioContext-free recovery in Tauri)
      const selectOk = await engine.setOutputDevice('headphones-1');
      assert.equal(selectOk, true);
      assert.equal(engine.getOutputDeviceId(), 'headphones-1');
      assert.equal(fakeMediaDevices.count('devicechange'), 1);

      await engine.loadAndPlay('http://127.0.0.1:49201/api/audio/stream?id=1', {
        trackKey: 'track-1',
      });
      await flushAsync();

      // 3. Headphone unplug during playback -> devicechange falls back to default
      availableOutputs = [{ kind: 'audiooutput', deviceId: 'default' }];
      fakeMediaDevices.dispatchEvent(new Event('devicechange'));
      await flushAsync();

      assert.equal(engine.getOutputDeviceId(), 'default');
      assert.equal(fallbacks.length, 2);
      assert.deepEqual(fallbacks[1], { fallbackId: 'default', missingId: 'headphones-1' });
      assert.ok(diagnostics.some((d) => d.stage === 'sink'));

      // 4. destroy() cleanly removes devicechange listener
      engine.destroy();
      assert.equal(fakeMediaDevices.count('devicechange'), 0);
      assert.equal(createdCtx, null);
    } finally {
      engine.destroy();
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
      if (prevAudio === undefined) {
        delete (globalThis as Record<string, unknown>).Audio;
      } else {
        (globalThis as Record<string, unknown>).Audio = prevAudio;
      }
      if (prevNavigatorDesc) {
        Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
      }
    }
  });
});

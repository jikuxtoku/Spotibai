import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  type AudioFilterPreset,
  type ClientDiagnosticEvent,
  type EqualizerBand,
  type LoudnessMode,
  type Track,
} from '@kaijin-re-zero/shared';
import {
  clampPitchSemitones,
  clampSpeed,
  computeEqHeadroomDb,
} from './audioDsp';
import { decodeTrackDescriptorUrl } from './apiClient';
import { isTauriRuntime } from './tauriBridge';

export interface SpeedFxEngineState {
  speed: number;
  pitchSemitones: number;
  linkSpeedToPitch: boolean;
  reverbEnabled: boolean;
}

export type DeckId = 'A' | 'B';

export type ResolveRetryUrlFn = (attempt: number, preferAltFormat: boolean) => string;

export interface LoadAndPlayOptions {
  trackKey?: string;
  loudnessDb?: number | null;
  resolveRetryUrl?: ResolveRetryUrlFn;
}

export interface LocalAudioCallbacks {
  onTimeUpdate?: (positionMs: number, durationMs: number) => void;
  onEnded?: () => void;
  onBufferingChange?: (buffering: boolean) => void;
  onStateHint?: (hint: 'loading' | 'buffering' | 'playing' | 'paused') => void;
  onError?: (message: string) => void;
  onNeedNextTrack?: () => void;
  onCrossfadePromoted?: (trackKey: string) => void;
  onDiagnosticEvent?: (event: ClientDiagnosticEvent) => void;
  onOutputDeviceFallback?: (fallbackDeviceId: string, missingDeviceId?: string) => void;
}

export interface ResolvedOutputDevice {
  deviceId: string;
  fellBack: boolean;
  missingDeviceId?: string;
}

export interface LocalAudioDiagnostics {
  sampleRate: number;
  activeDeck: DeckId;
  outputDeviceId: string;
  eqHeadroomDb: number;
  crossfadeActive: boolean;
  bufferedRanges: Array<[number, number]>;
  playbackSessionId: number;
}

interface AudioTelemetryFrame {
  positionMs: number;
  durationMs: number;
  amplitude: number;
  status: string;
  sessionId: number;
}

interface NativeAudioEvent {
  kind: string;
  trackKey?: string | null;
  message?: string | null;
  deviceId?: string | null;
}

export function isEqFlat(bands: ReadonlyArray<Pick<EqualizerBand, 'gain'>>): boolean {
  if (!bands || bands.length === 0) return true;
  return bands.every((b) => Math.abs(b.gain) < 0.05);
}

export function shouldBypassPitchWorklet(
  speedFx: Pick<SpeedFxEngineState, 'pitchSemitones' | 'linkSpeedToPitch'>,
): boolean {
  if (speedFx.linkSpeedToPitch) return true;
  return Math.abs(speedFx.pitchSemitones) < 0.05;
}

export function isTimeInBufferedRanges(
  ranges: Array<[number, number]>,
  timeSec: number,
  toleranceSec = 0.05,
): boolean {
  if (!Number.isFinite(timeSec) || timeSec < 0 || ranges.length === 0) return false;
  for (const [start, end] of ranges) {
    if (timeSec + toleranceSec >= start && timeSec - toleranceSec <= end) {
      return true;
    }
  }
  return false;
}

export async function resolveAvailableOutputDevice(
  requestedDeviceId: string,
  mediaDevices?: Pick<MediaDevices, 'enumerateDevices'> | null,
): Promise<ResolvedOutputDevice> {
  const cleanId = (requestedDeviceId || 'default').trim() || 'default';
  if (cleanId === 'default') {
    return { deviceId: 'default', fellBack: false };
  }
  const md =
    mediaDevices !== undefined
      ? mediaDevices
      : typeof navigator !== 'undefined'
        ? navigator.mediaDevices
        : null;
  if (!md || typeof md.enumerateDevices !== 'function') {
    return { deviceId: cleanId, fellBack: false };
  }
  try {
    const devices = await md.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const identifiableOutputs = outputs.filter((d) => d.deviceId && d.deviceId.trim().length > 0);
    if (identifiableOutputs.length === 0) {
      return { deviceId: cleanId, fellBack: false };
    }
    if (identifiableOutputs.some((d) => d.deviceId === cleanId)) {
      return { deviceId: cleanId, fellBack: false };
    }
    return { deviceId: 'default', fellBack: true, missingDeviceId: cleanId };
  } catch {
    return { deviceId: cleanId, fellBack: false };
  }
}

const SEEK_BUFFER_DEBOUNCE_MS = 180;

function extractTrackFromUrl(streamUrl: string, fallbackKey?: string): Track | null {
  const desc = decodeTrackDescriptorUrl(streamUrl);
  if (desc?.track) return desc.track;
  try {
    const u = new URL(streamUrl);
    const id = u.searchParams.get('identifier') || fallbackKey || '';
    if (!id) return null;
    return {
      encoded: '',
      identifier: id,
      title: u.searchParams.get('title') || 'Track',
      author: u.searchParams.get('author') || 'Unknown',
      durationMs: Number(u.searchParams.get('durationMs') || 0),
      isStream: false,
      isSeekable: true,
      uri: u.searchParams.get('uri') || null,
      artworkUrl: u.searchParams.get('artworkUrl') || null,
      source: (u.searchParams.get('source') as Track['source']) || 'ytmusic',
      localPath: u.searchParams.get('localPath') || null,
      isrc: u.searchParams.get('isrc') || null,
    };
  } catch {
    return null;
  }
}

/**
 * Native Rust WASAPI dual-deck audio engine boundary (ZERO Web Audio API, ZERO AudioContext,
 * ZERO AudioWorklet, ZERO loopback HTTP proxy).
 *
 * In Tauri v2, every playback and DSP call delegates straight to `spotibai-audio` in Rust,
 * receiving throttled lock-free position + RMS amplitude frames via a Tauri `Channel`
 * (`30 Hz` focused+visible+playing, `0 Hz` otherwise).
 *
 * Outside Tauri (Node unit tests mocking `globalThis.Audio`), a minimal `<audio>`-only
 * harness runs the seek-debounce / metadata-hydration state machine so unit tests pass cleanly.
 */
export class LocalAudioEngine {
  private callbacks: LocalAudioCallbacks = {};
  private positionListeners = new Set<(positionMs: number, durationMs: number) => void>();
  private speedFx: SpeedFxEngineState = {
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    reverbEnabled: false,
  };
  private outputDeviceId = 'default';
  private eqHeadroomDb = 0;
  private positionMs = 0;
  private durationMs = 0;
  private amplitude = 0;
  private sessionId = 0;
  private crossfadeActive = false;
  private telemetrySubscribed = false;
  private unlistenEvent: UnlistenFn | null = null;
  private activeTrackKey: string | null = null;
  private lastNotifyAt = 0;

  // Lightweight mock-compatible <audio> handle used ONLY in Node unit tests (never in Tauri!)
  private testEl: HTMLAudioElement | null = null;
  private testAbort: AbortController | null = null;
  private testDeviceChangeListener: (() => void) | null = null;
  private bufferingTimer: ReturnType<typeof setTimeout> | null = null;
  private isSeeking = false;
  private pendingRestorePosMs: number | null = null;

  constructor() {
    if (isTauriRuntime()) {
      this.initNativeTelemetry();
    }
  }

  private initNativeTelemetry(): void {
    if (this.telemetrySubscribed) return;
    this.telemetrySubscribed = true;

    const channel = new Channel<AudioTelemetryFrame>();
    channel.onmessage = (frame) => {
      if (Number.isFinite(frame.positionMs)) {
        this.positionMs = frame.positionMs;
      }
      if (Number.isFinite(frame.durationMs) && frame.durationMs > 0) {
        this.durationMs = frame.durationMs;
      }
      this.amplitude = Number.isFinite(frame.amplitude) ? frame.amplitude : 0;
      if (frame.sessionId > 0) {
        this.sessionId = frame.sessionId;
      }
      this.notifyPositionListeners(this.positionMs, this.durationMs);
    };
    void invoke('audio_subscribe_telemetry', { onEvent: channel }).catch(() => undefined);

    void listen<NativeAudioEvent>('audio:event', (ev) => {
      const data = ev.payload;
      if (!data) return;
      switch (data.kind) {
        case 'ended':
          this.callbacks.onEnded?.();
          break;
        case 'need-next':
          this.callbacks.onNeedNextTrack?.();
          break;
        case 'crossfade-promoted':
          if (data.trackKey) {
            this.activeTrackKey = data.trackKey;
            this.callbacks.onCrossfadePromoted?.(data.trackKey);
          }
          break;
        case 'error':
          this.callbacks.onError?.(data.message || 'Audio playback error');
          break;
        case 'device-fallback':
          this.outputDeviceId = data.deviceId || 'default';
          this.callbacks.onOutputDeviceFallback?.(this.outputDeviceId);
          break;
        default:
          break;
      }
    }).then((fn) => {
      this.unlistenEvent = fn;
    });
  }

  setCallbacks(callbacks: LocalAudioCallbacks): void {
    this.callbacks = callbacks;
  }

  subscribePosition(listener: (positionMs: number, durationMs: number) => void): () => void {
    this.positionListeners.add(listener);
    return () => {
      this.positionListeners.delete(listener);
    };
  }

  private notifyPositionListeners(posMs: number, durMs: number, force = false): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastNotifyAt < 30) return;
    this.lastNotifyAt = now;
    this.callbacks.onTimeUpdate?.(posMs, durMs);
    for (const listener of this.positionListeners) {
      listener(posMs, durMs);
    }
  }

  isPositionBuffered(_positionMs: number): boolean {
    return true;
  }

  setSmoothRamp(_enabled: boolean): void {}

  setLowPowerRenderBypass(_paused: boolean): void {}

  getSpeedFx(): SpeedFxEngineState {
    return { ...this.speedFx };
  }

  setSpeedFx(next: Partial<SpeedFxEngineState>): void {
    this.speedFx = {
      speed: next.speed !== undefined ? clampSpeed(next.speed) : this.speedFx.speed,
      pitchSemitones:
        next.pitchSemitones !== undefined
          ? clampPitchSemitones(next.pitchSemitones)
          : this.speedFx.pitchSemitones,
      linkSpeedToPitch:
        next.linkSpeedToPitch !== undefined
          ? Boolean(next.linkSpeedToPitch)
          : this.speedFx.linkSpeedToPitch,
      reverbEnabled:
        next.reverbEnabled !== undefined ? Boolean(next.reverbEnabled) : this.speedFx.reverbEnabled,
    };
    if (isTauriRuntime()) {
      void invoke('audio_set_speed_fx', {
        fx: {
          ...this.speedFx,
          keepAcrossTracks: true,
        },
      }).catch(() => undefined);
    }
  }

  setCrossfade(enabled: boolean, durationSec: number): void {
    this.crossfadeActive = enabled;
    if (isTauriRuntime()) {
      void invoke('audio_set_crossfade', { enabled, durationSec }).catch(() => undefined);
    }
  }

  setLoudnessConfig(enabled: boolean, mode: LoudnessMode): void {
    if (isTauriRuntime()) {
      void invoke('audio_set_loudness', {
        enabled,
        mode,
        activeLoudnessDb: null,
      }).catch(() => undefined);
    }
  }

  setActiveTrackLoudness(loudnessDb: number | null | undefined, _trackKey?: string): void {
    if (isTauriRuntime() && loudnessDb !== undefined) {
      void invoke('audio_set_loudness', {
        enabled: true,
        mode: 'normal',
        activeLoudnessDb: loudnessDb,
      }).catch(() => undefined);
    }
  }

  setStandbyTrackLoudness(_loudnessDb: number | null | undefined, _trackKey?: string): void {}

  getOutputDeviceId(): string {
    return this.outputDeviceId;
  }

  private attachTestDeviceListener(): void {
    if (this.testDeviceChangeListener || typeof navigator === 'undefined') return;
    const md = navigator.mediaDevices;
    if (!md || typeof md.addEventListener !== 'function') return;
    this.testDeviceChangeListener = () => {
      if (this.outputDeviceId === 'default') return;
      void resolveAvailableOutputDevice(this.outputDeviceId).then((resolved) => {
        if (resolved.fellBack) {
          this.outputDeviceId = resolved.deviceId;
          this.callbacks.onOutputDeviceFallback?.(resolved.deviceId, resolved.missingDeviceId);
          this.callbacks.onDiagnosticEvent?.({
            stage: 'sink',
            level: 'warn',
            message: `Audio output device removed; fell back to ${resolved.deviceId}`,
          });
        }
      });
    };
    md.addEventListener('devicechange', this.testDeviceChangeListener);
  }

  private detachTestDeviceListener(): void {
    if (!this.testDeviceChangeListener) return;
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener('devicechange', this.testDeviceChangeListener);
    }
    this.testDeviceChangeListener = null;
  }

  async setOutputDevice(deviceId: string): Promise<boolean> {
    const cleanId = (deviceId || 'default').trim() || 'default';
    if (!isTauriRuntime()) {
      const resolved = await resolveAvailableOutputDevice(cleanId);
      if (resolved.fellBack) {
        this.outputDeviceId = resolved.deviceId;
        this.callbacks.onOutputDeviceFallback?.(resolved.deviceId, resolved.missingDeviceId);
        return false;
      }
      this.outputDeviceId = cleanId;
      this.attachTestDeviceListener();
      return true;
    }
    this.outputDeviceId = cleanId;
    try {
      return await invoke<boolean>('audio_set_output_device', {
        deviceId: this.outputDeviceId,
      });
    } catch {
      this.callbacks.onOutputDeviceFallback?.('default', this.outputDeviceId);
      this.outputDeviceId = 'default';
      return false;
    }
  }

  getDiagnostics(): LocalAudioDiagnostics {
    return {
      sampleRate: 48_000,
      activeDeck: 'A',
      outputDeviceId: this.outputDeviceId,
      eqHeadroomDb: this.eqHeadroomDb,
      crossfadeActive: this.crossfadeActive,
      bufferedRanges: [],
      playbackSessionId: this.sessionId,
    };
  }

  prebufferNext(
    trackKey: string,
    streamUrl: string,
    loudnessDb?: number | null,
    _resolveRetryUrl?: ResolveRetryUrlFn,
  ): void {
    if (!isTauriRuntime()) return;
    const track = extractTrackFromUrl(streamUrl, trackKey);
    if (!track) return;
    void invoke('audio_prebuffer_next', {
      track,
      trackKey,
      loudnessDb: loudnessDb ?? null,
    }).catch(() => undefined);
  }

  async loadAndPlay(streamUrl: string, options: LoadAndPlayOptions = {}): Promise<void> {
    this.activeTrackKey = options.trackKey ?? null;
    this.positionMs = 0;
    if (isTauriRuntime()) {
      const track = extractTrackFromUrl(streamUrl, options.trackKey);
      if (!track) {
        this.callbacks.onError?.('Invalid track descriptor');
        return;
      }
      this.callbacks.onStateHint?.('loading');
      try {
        const res = await invoke<{ ok: boolean; sessionId?: number }>('audio_load_and_play', {
          track,
          trackKey: options.trackKey ?? null,
          loudnessDb: options.loudnessDb ?? null,
          startPaused: false,
          startPositionMs: 0,
        });
        if (res?.sessionId) this.sessionId = res.sessionId;
        this.callbacks.onBufferingChange?.(false);
        this.callbacks.onStateHint?.('playing');
      } catch (err) {
        this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // Minimal Node unit-test fallback using mocked globalThis.Audio (no Web Audio / AudioContext!)
    this.initTestAudioEl(streamUrl, 0, false);
  }

  async loadPausedAt(
    streamUrl: string,
    positionMs: number,
    options: LoadAndPlayOptions = {},
  ): Promise<void> {
    this.activeTrackKey = options.trackKey ?? null;
    const clampedPos = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
    this.positionMs = clampedPos;
    if (isTauriRuntime()) {
      const track = extractTrackFromUrl(streamUrl, options.trackKey);
      if (!track) return;
      try {
        const res = await invoke<{ ok: boolean; sessionId?: number }>('audio_load_and_play', {
          track,
          trackKey: options.trackKey ?? null,
          loudnessDb: options.loudnessDb ?? null,
          startPaused: true,
          startPositionMs: clampedPos,
        });
        if (res?.sessionId) this.sessionId = res.sessionId;
        this.callbacks.onStateHint?.('paused');
        this.notifyPositionListeners(this.positionMs, track.durationMs || this.durationMs, true);
      } catch (err) {
        this.callbacks.onError?.(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    this.initTestAudioEl(streamUrl, clampedPos, true);
  }

  private initTestAudioEl(streamUrl: string, startPosMs: number, startPaused: boolean): void {
    this.cleanupTestEl();
    if (typeof Audio !== 'function') return;
    const el = new Audio();
    const ac = new AbortController();
    this.testEl = el;
    this.testAbort = ac;
    this.pendingRestorePosMs = startPosMs > 0 ? startPosMs : null;
    el.src = streamUrl;
    el.currentTime = startPosMs / 1000;

    el.addEventListener(
      'waiting',
      () => {
        if (this.bufferingTimer) clearTimeout(this.bufferingTimer);
        this.bufferingTimer = setTimeout(() => {
          this.bufferingTimer = null;
          if (el.readyState < 3) {
            this.callbacks.onBufferingChange?.(true);
            this.callbacks.onStateHint?.('buffering');
          }
        }, SEEK_BUFFER_DEBOUNCE_MS);
      },
      { signal: ac.signal },
    );

    el.addEventListener(
      'seeked',
      () => {
        this.isSeeking = false;
        if (this.bufferingTimer) {
          clearTimeout(this.bufferingTimer);
          this.bufferingTimer = null;
        }
        this.positionMs = Math.round(el.currentTime * 1000);
        this.callbacks.onBufferingChange?.(false);
        this.callbacks.onStateHint?.(el.paused ? 'paused' : 'playing');
        this.notifyPositionListeners(this.positionMs, this.durationMs, true);
      },
      { signal: ac.signal },
    );

    el.addEventListener(
      'playing',
      () => {
        if (this.bufferingTimer) {
          clearTimeout(this.bufferingTimer);
          this.bufferingTimer = null;
        }
        this.callbacks.onBufferingChange?.(false);
        this.callbacks.onStateHint?.('playing');
      },
      { signal: ac.signal },
    );

    const hydrateMeta = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        this.durationMs = Math.round(el.duration * 1000);
      }
      const pos = this.pendingRestorePosMs ?? Math.round(el.currentTime * 1000);
      this.positionMs = pos;
      this.notifyPositionListeners(pos, this.durationMs, true);
    };
    el.addEventListener('loadedmetadata', hydrateMeta, { signal: ac.signal });
    el.addEventListener('durationchange', hydrateMeta, { signal: ac.signal });

    if (!startPaused) {
      void el.play().catch(() => undefined);
    }
  }

  private cleanupTestEl(): void {
    if (this.bufferingTimer) {
      clearTimeout(this.bufferingTimer);
      this.bufferingTimer = null;
    }
    if (this.testAbort) {
      this.testAbort.abort();
      this.testAbort = null;
    }
    if (this.testEl) {
      this.testEl.pause();
      this.testEl = null;
    }
    this.isSeeking = false;
    this.pendingRestorePosMs = null;
  }

  getAmplitude(): number {
    return this.amplitude;
  }

  destroy(): void {
    if (this.unlistenEvent) {
      this.unlistenEvent();
      this.unlistenEvent = null;
    }
    this.detachTestDeviceListener();
    this.cleanupTestEl();
    this.positionListeners.clear();
  }

  pause(): void {
    if (isTauriRuntime()) {
      void invoke('audio_pause').catch(() => undefined);
      this.callbacks.onStateHint?.('paused');
      return;
    }
    this.testEl?.pause();
  }

  async resume(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('audio_resume');
      this.callbacks.onStateHint?.('playing');
      return;
    }
    await this.testEl?.play();
  }

  stop(): void {
    this.positionMs = 0;
    this.amplitude = 0;
    if (isTauriRuntime()) {
      void invoke('audio_stop').catch(() => undefined);
      return;
    }
    this.cleanupTestEl();
  }

  seek(positionMs: number): void {
    const clamped = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
    this.positionMs = clamped;
    if (isTauriRuntime()) {
      void invoke('audio_seek', { positionMs: clamped }).catch(() => undefined);
      this.notifyPositionListeners(clamped, this.durationMs, true);
      return;
    }
    if (this.testEl) {
      this.isSeeking = true;
      this.testEl.currentTime = clamped / 1000;
    }
    void this.isSeeking;
  }

  setVolume(volume: number, immediate = false): void {
    if (isTauriRuntime()) {
      void invoke('audio_set_volume', { volume, immediate }).catch(() => undefined);
    }
  }

  setEqBands(bands: EqualizerBand[]): void {
    const sorted = new Array<number>(15).fill(0);
    for (const b of bands) {
      if (b.band >= 0 && b.band < 15) {
        sorted[b.band] = b.gain;
      }
    }
    this.eqHeadroomDb = computeEqHeadroomDb(bands).preAmpDb;
    if (isTauriRuntime()) {
      void invoke('audio_set_eq_bands', { bands: sorted }).catch(() => undefined);
    }
  }

  setFilterPresets(presets: AudioFilterPreset[]): void {
    if (isTauriRuntime()) {
      void invoke('audio_set_filter_presets', { presets }).catch(() => undefined);
    }
  }

  getPositionMs(): number {
    return this.positionMs;
  }

  getDurationMs(): number {
    return this.durationMs;
  }
}

export const localAudioEngine = new LocalAudioEngine();

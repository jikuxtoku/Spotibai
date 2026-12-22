import {
  EQ_BAND_FREQUENCIES,
  type AudioFilterPreset,
  type ClientDiagnosticEvent,
  type EqualizerBand,
  type LoudnessMode,
} from '@kaijin-re-zero/shared';
import {
  bandGainToDb,
  buildEqualPowerCurves,
  clampPitchSemitones,
  clampSpeed,
  computeEqHeadroomDb,
  computeLoudnessGain,
  generateRoomImpulseResponse,
  semitonesToSpeed,
  volumeToPerceptualGain,
} from './audioDsp';
import {
  PITCH_SHIFTER_WORKLET_CODE,
  PITCH_SHIFTER_WORKLET_NAME,
} from './pitchShifterWorklet';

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

interface AudioDeck {
  id: DeckId;
  el: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gainNode: GainNode | null;
  sessionId: number;
  trackKey: string | null;
  loudnessDb: number | null;
  resolveRetryUrl: ResolveRetryUrlFn | null;
  retryAttempt: number;
  isPrebuffered: boolean;
  readyForHandoff: boolean;
  lastKnownPositionMs: number;
  pendingSeekCleanup: (() => void) | null;
  listenerAbort: AbortController;
}

interface SinkCapableTarget {
  setSinkId?: (deviceId: string) => Promise<void>;
}

const PREBUFFER_TRIGGER_MS = 15_000;
const GAPLESS_HANDOFF_MS = 80;
const CROSSFADE_CURVE_SAMPLES = 64;
const RETRY_DELAYS_MS = [350, 900] as const;
const CONTEXT_RECOVERY_COOLDOWN_MS = 500;
const BUFFERING_DEBOUNCE_MS = 180;
const SEEK_RESTORE_FALLBACK_MS = 40;
const IDLE_CTX_SUSPEND_MS = 30_000;

export function isEqFlat(bands: ReadonlyArray<Pick<EqualizerBand, 'gain'>>): boolean {
  if (bands.length === 0) return true;
  return bands.every((b) => Math.abs(b.gain) < 0.05);
}

export function shouldBypassPitchWorklet(
  speedFx: Pick<SpeedFxEngineState, 'pitchSemitones' | 'linkSpeedToPitch'>,
): boolean {
  return speedFx.linkSpeedToPitch || Math.abs(speedFx.pitchSemitones) < 0.05;
}

export function isTimeInBufferedRanges(
  ranges: Array<[number, number]>,
  timeSec: number,
  toleranceSec = 0.05,
): boolean {
  if (!Number.isFinite(timeSec) || timeSec < 0) return false;
  for (const [start, end] of ranges) {
    if (timeSec >= start - toleranceSec && timeSec <= end + toleranceSec) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a configured `audiooutput` device ID against `navigator.mediaDevices.enumerateDevices()`.
 * Falls back cleanly to `'default'` when the requested non-default device is no longer present.
 */
export async function resolveAvailableOutputDevice(
  requestedDeviceId: string,
  mediaDevices?: Pick<MediaDevices, 'enumerateDevices'> | null,
): Promise<ResolvedOutputDevice> {
  const normalized = (requestedDeviceId || 'default').trim() || 'default';
  if (normalized === 'default') {
    return { deviceId: 'default', fellBack: false };
  }

  const devicesApi =
    mediaDevices !== undefined
      ? mediaDevices
      : typeof navigator !== 'undefined'
        ? navigator.mediaDevices
        : undefined;

  if (!devicesApi || typeof devicesApi.enumerateDevices !== 'function') {
    return { deviceId: normalized, fellBack: false };
  }

  try {
    const devices = await devicesApi.enumerateDevices();
    const audioOutputs = devices.filter((d) => d.kind === 'audiooutput');
    // When browser redacts all device IDs (e.g., restricted permission context),
    // skip pre-validation and let setSinkId attempt binding directly.
    if (audioOutputs.length > 0 && audioOutputs.every((d) => !d.deviceId)) {
      return { deviceId: normalized, fellBack: false };
    }
    const found = audioOutputs.some((d) => d.deviceId === normalized);
    if (!found) {
      return {
        deviceId: 'default',
        fellBack: true,
        missingDeviceId: normalized,
      };
    }
    return { deviceId: normalized, fellBack: false };
  } catch {
    return { deviceId: normalized, fellBack: false };
  }
}

function readBufferedRanges(el: HTMLAudioElement | null): Array<[number, number]> {
  if (!el || !el.buffered) return [];
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < el.buffered.length; i++) {
    try {
      const start = Math.round(el.buffered.start(i) * 1000);
      const end = Math.round(el.buffered.end(i) * 1000);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        ranges.push([start, end]);
      }
    } catch {
      // Ignore transient TimeRanges errors
    }
  }
  return ranges;
}

/**
 * Local PC Web Audio playback engine for "This PC" dual-output mode.
 * Dual-Deck (Deck A + Deck B) 48 kHz Web Audio graph with equal-power crossfade,
 * gapless handoff, LUFS loudness normalization, automatic EQ headroom pre-amp,
 * 15-band BiquadFilterNode EQ, soft-knee -1 dBTP limiter, monotonic session guards,
 * and self-healing MediaError recovery.
 */
export class LocalAudioEngine {
  private ctx: AudioContext | null = null;
  private mixBus: GainNode | null = null;
  private pitchWorkletNode: AudioWorkletNode | null = null;
  private pitchWorkletLoading = false;
  private pitchWorkletConnected = false;
  private eqPreAmpGain: GainNode | null = null;
  private postEqNode: GainNode | null = null;
  private eqFilters: BiquadFilterNode[] = [];
  private eqBypassed = true;
  private reverbDryGain: GainNode | null = null;
  private reverbWetGain: GainNode | null = null;
  private convolverNode: ConvolverNode | null = null;
  private reverbConnected = false;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  private masterVolumeGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuffer: Uint8Array<ArrayBuffer> | null = null;

  private decks: Record<DeckId, AudioDeck> | null = null;
  private activeDeckId: DeckId = 'A';
  private callbacks: LocalAudioCallbacks = {};
  private readonly positionListeners = new Set<(positionMs: number, durationMs: number) => void>();
  private lastPositionNotifyAt = 0;

  private playbackSessionId = 0;
  private activeSessionId = 0;
  private needNextRequestedForSession = 0;

  private targetVolume = 80; // 0..150
  private smoothRamp = true;
  private activeFilterPresets: AudioFilterPreset[] = [];
  private pendingEqBands: EqualizerBand[] = [];
  private eqHeadroomDb = 0;

  private speedFx: SpeedFxEngineState = {
    speed: 1.0,
    pitchSemitones: 0,
    linkSpeedToPitch: false,
    reverbEnabled: false,
  };
  private lowPowerRenderBypass = false;

  private crossfadeEnabled = false;
  private crossfadeDurationSec = 4;
  private crossfadeActive = false;

  private loudnessEnabled = false;
  private loudnessMode: LoudnessMode = 'normal';
  private outputDeviceId = 'default';
  private outputDeviceSeq = 0;

  private lifecycleGeneration = 0;
  private recoveryInFlight: Promise<void> | null = null;
  private pendingDeviceChangeRecovery = false;
  private lastContextStateRecoveryAt = 0;
  private monitoredCtx: AudioContext | null = null;
  private monitoredMediaDevices: MediaDevices | null = null;
  private deviceRecoveryAbort: AbortController | null = null;

  private pauseTimer: number | null = null;
  private crossfadeCleanupTimer: number | null = null;
  private recoveryTimer: number | null = null;
  private bufferingDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private seekRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  private seekGainDimmed = false;

  private readonly boundContextStateChange = () => {
    this.handleContextStateChange();
  };

  private readonly boundMediaDeviceChange = () => {
    this.handleMediaDeviceChange();
  };

  setCallbacks(callbacks: LocalAudioCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Subscribes directly to throttled (<= 4 Hz) playback position updates so UI progress
   * bars can mutate DOM refs directly without triggering full React/Zustand re-renders.
   */
  subscribePosition(listener: (positionMs: number, durationMs: number) => void): () => void {
    this.positionListeners.add(listener);
    return () => {
      this.positionListeners.delete(listener);
    };
  }

  isPositionBuffered(positionMs: number): boolean {
    if (!this.decks) return false;
    const active = this.decks[this.activeDeckId];
    const buf = active.el.buffered;
    if (!buf || buf.length === 0) return false;
    const ranges: Array<[number, number]> = [];
    for (let i = 0; i < buf.length; i += 1) {
      ranges.push([buf.start(i), buf.end(i)]);
    }
    return isTimeInBufferedRanges(ranges, Math.max(0, positionMs / 1000));
  }

  private notifyPositionListeners(posMs: number, durMs: number, force = false): void {
    if (this.positionListeners.size === 0) return;
    if (!force && this.lowPowerRenderBypass) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastPositionNotifyAt < 240) return;
    this.lastPositionNotifyAt = now;
    for (const listener of this.positionListeners) {
      try {
        listener(posMs, durMs);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  setSmoothRamp(enabled: boolean): void {
    this.smoothRamp = enabled;
  }

  setLowPowerRenderBypass(paused: boolean): void {
    this.lowPowerRenderBypass = Boolean(paused);
  }

  getSpeedFx(): SpeedFxEngineState {
    return { ...this.speedFx };
  }

  setSpeedFx(next: Partial<SpeedFxEngineState>): void {
    const speed =
      next.speed !== undefined ? clampSpeed(next.speed) : this.speedFx.speed;
    const pitchSemitones =
      next.pitchSemitones !== undefined
        ? clampPitchSemitones(next.pitchSemitones)
        : this.speedFx.pitchSemitones;
    const linkSpeedToPitch =
      next.linkSpeedToPitch !== undefined
        ? Boolean(next.linkSpeedToPitch)
        : this.speedFx.linkSpeedToPitch;
    const reverbEnabled =
      next.reverbEnabled !== undefined
        ? Boolean(next.reverbEnabled)
        : this.speedFx.reverbEnabled;

    this.speedFx = {
      speed,
      pitchSemitones,
      linkSpeedToPitch,
      reverbEnabled,
    };

    if (this.decks) {
      this.applyPlaybackRateToElement(this.decks.A.el);
      this.applyPlaybackRateToElement(this.decks.B.el);
    }

    this.applyPitchShiftParam();
    this.applyReverbMix();
  }

  private applyPitchShiftParam(): void {
    const shouldBypass = shouldBypassPitchWorklet(this.speedFx);
    if (shouldBypass) {
      if (this.pitchWorkletNode && this.pitchWorkletConnected && this.mixBus && this.eqPreAmpGain) {
        try {
          this.mixBus.disconnect(this.pitchWorkletNode);
          this.pitchWorkletNode.disconnect(this.eqPreAmpGain);
          this.mixBus.connect(this.eqPreAmpGain);
        } catch {
          // Ignore disconnect errors
        }
        this.pitchWorkletConnected = false;
      }
      return;
    }

    if (!this.ctx || !this.mixBus || !this.eqPreAmpGain) return;
    if (!this.pitchWorkletNode) {
      void this.loadPitchShifterWorklet(this.ctx, this.mixBus, this.eqPreAmpGain);
      return;
    }
    if (!this.pitchWorkletConnected) {
      try {
        this.mixBus.disconnect(this.eqPreAmpGain);
        this.mixBus.connect(this.pitchWorkletNode);
        this.pitchWorkletNode.connect(this.eqPreAmpGain);
        this.pitchWorkletConnected = true;
      } catch {
        // Ignore graph splice errors
      }
    }
    const param = this.pitchWorkletNode.parameters.get('pitchRatio');
    if (!param) return;
    const ratio = semitonesToSpeed(this.speedFx.pitchSemitones);
    const now = this.ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setTargetAtTime(ratio, now, 0.02);
  }

  private applyReverbMix(): void {
    if (!this.ctx || !this.reverbDryGain || !this.reverbWetGain || !this.postEqNode) return;
    const wantReverb = this.speedFx.reverbEnabled;
    const targetDry = wantReverb ? 0.86 : 1.0;
    const targetWet = wantReverb ? 0.32 : 0.0;

    if (wantReverb) {
      if (!this.convolverNode) {
        const convolverNode = this.ctx.createConvolver();
        convolverNode.normalize = true;
        const ir = generateRoomImpulseResponse(this.ctx.sampleRate, 2.1, 2.6);
        const irBuffer = this.ctx.createBuffer(2, ir.length, this.ctx.sampleRate);
        irBuffer.copyToChannel(new Float32Array(ir.left), 0);
        irBuffer.copyToChannel(new Float32Array(ir.right), 1);
        convolverNode.buffer = irBuffer;
        this.convolverNode = convolverNode;
      }
      if (!this.reverbConnected && this.convolverNode && this.masterVolumeGain) {
        try {
          this.postEqNode.connect(this.convolverNode);
          this.convolverNode.connect(this.reverbWetGain);
          this.reverbWetGain.connect(this.masterVolumeGain);
          this.reverbConnected = true;
        } catch {
          // Ignore already connected
        }
      }
      this.rampParam(this.reverbDryGain.gain, targetDry, 0.06);
      this.rampParam(this.reverbWetGain.gain, targetWet, 0.06);
      return;
    }

    this.rampParam(this.reverbDryGain.gain, targetDry, 0.04);
    this.rampParam(this.reverbWetGain.gain, targetWet, 0.04);
    // Fully disconnect ConvolverNode so 2.1s stereo FFT convolution burns 0% CPU when Reverb is off
    if (this.reverbConnected && this.convolverNode) {
      try {
        this.postEqNode.disconnect(this.convolverNode);
        this.convolverNode.disconnect(this.reverbWetGain);
        if (this.masterVolumeGain) {
          this.reverbWetGain.disconnect(this.masterVolumeGain);
        }
      } catch {
        // Ignore already disconnected
      }
      this.reverbConnected = false;
    }
  }

  private updateEqGraphBypass(bypass: boolean): void {
    if (bypass === this.eqBypassed || !this.eqPreAmpGain || !this.postEqNode || this.eqFilters.length === 0) {
      this.eqBypassed = bypass;
      return;
    }
    try {
      if (bypass) {
        this.eqPreAmpGain.disconnect(this.eqFilters[0]!);
        this.eqFilters[this.eqFilters.length - 1]!.disconnect(this.postEqNode);
        this.eqPreAmpGain.connect(this.postEqNode);
      } else {
        this.eqPreAmpGain.disconnect(this.postEqNode);
        this.eqPreAmpGain.connect(this.eqFilters[0]!);
        this.eqFilters[this.eqFilters.length - 1]!.connect(this.postEqNode);
      }
      this.eqBypassed = bypass;
    } catch {
      // Ignore graph toggle mismatch
    }
  }

  private cancelIdleSuspend(): void {
    if (this.idleSuspendTimer !== null) {
      globalThis.clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private scheduleIdleSuspend(): void {
    this.cancelIdleSuspend();
    if (!this.ctx || typeof this.ctx.suspend !== 'function') return;
    const capturedGen = this.lifecycleGeneration;
    this.idleSuspendTimer = globalThis.setTimeout(() => {
      this.idleSuspendTimer = null;
      if (capturedGen !== this.lifecycleGeneration || !this.ctx) return;
      if (this.crossfadeActive) return;
      const anyPlaying =
        this.decks && (!this.decks.A.el.paused || !this.decks.B.el.paused);
      if (anyPlaying) return;
      if (this.ctx.state === 'running') {
        void this.ctx.suspend().catch(() => undefined);
      }
    }, IDLE_CTX_SUSPEND_MS);
  }

  private async loadPitchShifterWorklet(
    ctx: AudioContext,
    mixBus: GainNode,
    eqPreAmpGain: GainNode,
  ): Promise<void> {
    if (this.pitchWorkletLoading || this.pitchWorkletNode) return;
    if (!ctx.audioWorklet || typeof Blob === 'undefined' || typeof URL === 'undefined') return;
    this.pitchWorkletLoading = true;
    let blobUrl: string | null = null;
    try {
      const blob = new Blob([PITCH_SHIFTER_WORKLET_CODE], {
        type: 'application/javascript',
      });
      blobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(blobUrl);
      if (this.ctx !== ctx) return;

      const node = new AudioWorkletNode(ctx, PITCH_SHIFTER_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });

      // Only splice pitch shifter when pitch shift is actually active
      this.pitchWorkletNode = node;
      if (!shouldBypassPitchWorklet(this.speedFx)) {
        mixBus.disconnect(eqPreAmpGain);
        mixBus.connect(node);
        node.connect(eqPreAmpGain);
        this.pitchWorkletConnected = true;
        this.applyPitchShiftParam();
      } else {
        this.pitchWorkletConnected = false;
      }
    } catch (err) {
      this.emitDiagnostic({
        stage: 'audio-context',
        level: 'warn',
        message: `Pitch shifter AudioWorklet unavailable (using native playbackRate): ${err instanceof Error ? err.message : String(err)}`,
        playbackSessionId: this.activeSessionId,
        sampleRate: ctx.sampleRate,
      });
    } finally {
      this.pitchWorkletLoading = false;
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // Ignore revoke failure
        }
      }
    }
  }

  setCrossfade(enabled: boolean, durationSec: number): void {
    this.crossfadeEnabled = Boolean(enabled);
    const clamped = Number.isFinite(durationSec) ? Math.max(0, Math.min(12, durationSec)) : 0;
    this.crossfadeDurationSec = clamped;
  }

  setLoudnessConfig(enabled: boolean, mode: LoudnessMode): void {
    this.loudnessEnabled = Boolean(enabled);
    this.loudnessMode = mode;
    if (!this.crossfadeActive && this.decks) {
      const active = this.getActiveDeck();
      const { gainLinear } = computeLoudnessGain(
        active.loudnessDb,
        this.loudnessEnabled,
        this.loudnessMode,
      );
      this.rampParam(active.gainNode?.gain ?? null, gainLinear, 0.08);
    }
  }

  setActiveTrackLoudness(loudnessDb: number | null | undefined, trackKey?: string): void {
    if (!this.decks) return;
    const active = this.getActiveDeck();
    if (trackKey && active.trackKey && active.trackKey !== trackKey) return;
    active.loudnessDb = typeof loudnessDb === 'number' && Number.isFinite(loudnessDb) ? loudnessDb : null;
    if (!this.crossfadeActive) {
      const { gainLinear } = computeLoudnessGain(
        active.loudnessDb,
        this.loudnessEnabled,
        this.loudnessMode,
      );
      this.rampParam(active.gainNode?.gain ?? null, gainLinear, 0.08);
    }
  }

  setStandbyTrackLoudness(loudnessDb: number | null | undefined, trackKey?: string): void {
    if (!this.decks) return;
    const standby = this.getStandbyDeck();
    if (trackKey && standby.trackKey && standby.trackKey !== trackKey) return;
    standby.loudnessDb = typeof loudnessDb === 'number' && Number.isFinite(loudnessDb) ? loudnessDb : null;
  }

  getOutputDeviceId(): string {
    return this.outputDeviceId;
  }

  async setOutputDevice(deviceId: string): Promise<boolean> {
    const requested = (deviceId || 'default').trim() || 'default';
    // Only register navigator.mediaDevices devicechange eagerly for explicit non-default sinks
    // (or once ensureGraph() initializes audio) so idle startup never spawns Chromium VideoCapture/Audio services.
    if (requested !== 'default' || this.ctx !== null) {
      this.attachMediaDeviceListener();
    }
    return this.applyOutputDevice(requested, { validate: true });
  }

  private async applyOutputDevice(
    deviceId: string,
    options: { validate: boolean; fallbackFromDeviceId?: string },
  ): Promise<boolean> {
    const seq = ++this.outputDeviceSeq;
    const requested = (deviceId || 'default').trim() || 'default';
    let resolved = requested;
    let fallbackFrom = options.fallbackFromDeviceId;

    if (options.validate && requested !== 'default') {
      const check = await resolveAvailableOutputDevice(requested);
      if (seq !== this.outputDeviceSeq) {
        return false;
      }
      if (check.fellBack) {
        resolved = check.deviceId;
        fallbackFrom = check.missingDeviceId ?? requested;
        this.emitDiagnostic({
          stage: 'sink',
          level: 'warn',
          message: `Saved audio output device "${fallbackFrom}" is unavailable. Falling back to default.`,
          playbackSessionId: this.activeSessionId,
          sampleRate: this.ctx?.sampleRate ?? null,
        });
      }
    }

    this.outputDeviceId = resolved;

    const applyToTargets = async (targetId: string): Promise<boolean> => {
      const sinkId = targetId === 'default' ? '' : targetId;
      let applied = false;

      if (this.ctx) {
        const ctxSink = this.ctx as unknown as SinkCapableTarget;
        if (typeof ctxSink.setSinkId === 'function') {
          await ctxSink.setSinkId(sinkId);
          return true;
        }
      }

      if (this.decks) {
        for (const deck of [this.decks.A, this.decks.B]) {
          const elSink = deck.el as unknown as SinkCapableTarget;
          if (typeof elSink.setSinkId === 'function') {
            await elSink.setSinkId(sinkId);
            applied = true;
          }
        }
      }

      return applied || targetId === 'default';
    };

    try {
      await applyToTargets(resolved);
      if (seq !== this.outputDeviceSeq) {
        return false;
      }
      if (fallbackFrom) {
        this.notifyOutputDeviceFallback('default', fallbackFrom);
        return false;
      }
      return true;
    } catch (err) {
      if (seq !== this.outputDeviceSeq) {
        return false;
      }
      const missing = fallbackFrom ?? (resolved !== 'default' ? resolved : undefined);
      this.outputDeviceId = 'default';
      this.emitDiagnostic({
        stage: 'sink',
        level: 'warn',
        message: `Failed to set audio output device "${resolved}": ${err instanceof Error ? err.message : String(err)}. Falling back to default.`,
        playbackSessionId: this.activeSessionId,
        sampleRate: this.ctx?.sampleRate ?? null,
      });
      try {
        await applyToTargets('default');
      } catch {
        // Ignore secondary fallback errors
      }
      if (missing) {
        this.notifyOutputDeviceFallback('default', missing);
      }
      return false;
    }
  }

  private notifyOutputDeviceFallback(fallbackDeviceId: string, missingDeviceId?: string): void {
    try {
      this.callbacks.onOutputDeviceFallback?.(fallbackDeviceId, missingDeviceId);
    } catch {
      // Never let UI fallback handlers disrupt audio recovery
    }
  }

  private isActivelyPlaying(): boolean {
    if (!this.decks || this.activeSessionId === 0 || this.pauseTimer !== null) {
      return false;
    }
    const active = this.decks[this.activeDeckId];
    return !active.el.paused && !active.el.ended;
  }

  private isContextSuspendedOrInterrupted(ctx: AudioContext | null): boolean {
    if (!ctx) return false;
    const state = ctx.state as string;
    return state === 'suspended' || state === 'interrupted';
  }

  private attachMediaDeviceListener(): void {
    if (!this.deviceRecoveryAbort || this.deviceRecoveryAbort.signal.aborted) {
      this.deviceRecoveryAbort = new AbortController();
    }
    if (this.monitoredMediaDevices) return;
    if (typeof navigator === 'undefined') return;
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== 'function') return;
    mediaDevices.addEventListener('devicechange', this.boundMediaDeviceChange);
    this.monitoredMediaDevices = mediaDevices;
  }

  private attachContextStateListener(ctx: AudioContext): void {
    if (!this.deviceRecoveryAbort || this.deviceRecoveryAbort.signal.aborted) {
      this.deviceRecoveryAbort = new AbortController();
    }
    if (this.monitoredCtx === ctx) return;
    if (this.monitoredCtx && typeof this.monitoredCtx.removeEventListener === 'function') {
      try {
        this.monitoredCtx.removeEventListener('statechange', this.boundContextStateChange);
      } catch {
        // Ignore detach errors on previous context
      }
    }
    if (typeof ctx.addEventListener === 'function') {
      ctx.addEventListener('statechange', this.boundContextStateChange);
      this.monitoredCtx = ctx;
    }
  }

  private detachDeviceRecoveryListeners(): void {
    if (this.deviceRecoveryAbort) {
      this.deviceRecoveryAbort.abort();
      this.deviceRecoveryAbort = null;
    }
    if (this.monitoredCtx) {
      try {
        if (typeof this.monitoredCtx.removeEventListener === 'function') {
          this.monitoredCtx.removeEventListener('statechange', this.boundContextStateChange);
        }
      } catch {
        // Ignore teardown errors
      }
      this.monitoredCtx = null;
    }
    if (this.monitoredMediaDevices) {
      try {
        if (typeof this.monitoredMediaDevices.removeEventListener === 'function') {
          this.monitoredMediaDevices.removeEventListener(
            'devicechange',
            this.boundMediaDeviceChange,
          );
        }
      } catch {
        // Ignore teardown errors
      }
      this.monitoredMediaDevices = null;
    }
  }

  private handleContextStateChange(): void {
    if (!this.ctx) return;
    if (!this.isContextSuspendedOrInterrupted(this.ctx)) return;
    if (!this.isActivelyPlaying()) return;
    this.scheduleAudioOutputRecovery('context-statechange');
  }

  private handleMediaDeviceChange(): void {
    this.scheduleAudioOutputRecovery('devicechange');
  }

  private scheduleAudioOutputRecovery(reason: 'devicechange' | 'context-statechange'): void {
    if (reason === 'context-statechange') {
      if (!this.isActivelyPlaying() || !this.isContextSuspendedOrInterrupted(this.ctx)) {
        return;
      }
      if (this.recoveryInFlight) return;
      const now = Date.now();
      if (now - this.lastContextStateRecoveryAt < CONTEXT_RECOVERY_COOLDOWN_MS) {
        return;
      }
      this.lastContextStateRecoveryAt = now;
    } else if (this.recoveryInFlight) {
      this.pendingDeviceChangeRecovery = true;
      return;
    }

    const gen = this.lifecycleGeneration;
    const signal = this.deviceRecoveryAbort?.signal ?? null;
    const run = this.performAudioOutputRecovery(reason, gen, signal).finally(() => {
      if (this.recoveryInFlight === run) {
        this.recoveryInFlight = null;
      }
      if (
        this.pendingDeviceChangeRecovery &&
        gen === this.lifecycleGeneration &&
        !signal?.aborted
      ) {
        this.pendingDeviceChangeRecovery = false;
        this.scheduleAudioOutputRecovery('devicechange');
      }
    });
    this.recoveryInFlight = run;
  }

  private async performAudioOutputRecovery(
    reason: 'devicechange' | 'context-statechange',
    lifecycleGen: number,
    signal: AbortSignal | null,
  ): Promise<void> {
    if (lifecycleGen !== this.lifecycleGeneration || signal?.aborted) return;

    const deviceSeqAtStart = this.outputDeviceSeq;
    const currentDeviceId = this.outputDeviceId;
    const resolved = await resolveAvailableOutputDevice(currentDeviceId);

    if (
      lifecycleGen !== this.lifecycleGeneration ||
      signal?.aborted ||
      deviceSeqAtStart !== this.outputDeviceSeq
    ) {
      return;
    }

    const hasAudioTargets = this.ctx !== null || this.decks !== null;
    const shouldReapplySink =
      resolved.fellBack ||
      (reason === 'devicechange' && hasAudioTargets) ||
      this.isActivelyPlaying();

    if (resolved.fellBack && resolved.missingDeviceId) {
      this.emitDiagnostic({
        stage: 'sink',
        level: 'warn',
        message: `Audio output device "${resolved.missingDeviceId}" disconnected (${reason}). Falling back to default.`,
        playbackSessionId: this.activeSessionId,
        sampleRate: this.ctx?.sampleRate ?? null,
      });
    } else if (reason === 'devicechange' && hasAudioTargets) {
      this.emitDiagnostic({
        stage: 'sink',
        level: 'info',
        message: `Audio device change detected; rebinding output sink "${resolved.deviceId}".`,
        playbackSessionId: this.activeSessionId,
        sampleRate: this.ctx?.sampleRate ?? null,
      });
    }

    if (shouldReapplySink) {
      await this.applyOutputDevice(resolved.deviceId, {
        validate: false,
        fallbackFromDeviceId: resolved.fellBack ? resolved.missingDeviceId : undefined,
      });
    }

    if (lifecycleGen !== this.lifecycleGeneration || signal?.aborted) return;

    if (this.ctx && this.isActivelyPlaying() && this.isContextSuspendedOrInterrupted(this.ctx)) {
      const prevState = this.ctx.state as string;
      try {
        await this.ctx.resume();
        if (lifecycleGen !== this.lifecycleGeneration || signal?.aborted) return;
        this.emitDiagnostic({
          stage: 'audio-context',
          level: 'info',
          message: `Recovered AudioContext from "${prevState}" to "${this.ctx.state}" after ${reason}.`,
          playbackSessionId: this.activeSessionId,
          sampleRate: this.ctx.sampleRate,
        });
      } catch (err) {
        if (lifecycleGen !== this.lifecycleGeneration || signal?.aborted) return;
        this.emitDiagnostic({
          stage: 'audio-context',
          level: 'warn',
          message: `Failed to resume AudioContext after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
          playbackSessionId: this.activeSessionId,
          sampleRate: this.ctx?.sampleRate ?? null,
        });
      }
    }
  }

  getDiagnostics(): LocalAudioDiagnostics {
    const active = this.decks ? this.getActiveDeck() : null;
    return {
      sampleRate: this.ctx?.sampleRate ?? 48000,
      activeDeck: this.activeDeckId,
      outputDeviceId: this.outputDeviceId,
      eqHeadroomDb: this.eqHeadroomDb,
      crossfadeActive: this.crossfadeActive,
      bufferedRanges: readBufferedRanges(active?.el ?? null),
      playbackSessionId: this.activeSessionId,
    };
  }

  private getActiveDeck(): AudioDeck {
    const decks = this.ensureGraph();
    return decks[this.activeDeckId];
  }

  private getStandbyDeck(): AudioDeck {
    const decks = this.ensureGraph();
    return decks[this.activeDeckId === 'A' ? 'B' : 'A'];
  }

  private emitDiagnostic(event: ClientDiagnosticEvent): void {
    try {
      this.callbacks.onDiagnosticEvent?.(event);
    } catch {
      // Never let diagnostics disrupt playback
    }
  }

  private createDeck(id: DeckId): AudioDeck {
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    const listenerAbort = new AbortController();
    const sig = { signal: listenerAbort.signal };

    const deck: AudioDeck = {
      id,
      el,
      source: null,
      gainNode: null,
      sessionId: 0,
      trackKey: null,
      loudnessDb: null,
      resolveRetryUrl: null,
      retryAttempt: 0,
      isPrebuffered: false,
      readyForHandoff: false,
      lastKnownPositionMs: 0,
      pendingSeekCleanup: null,
      listenerAbort,
    };

    el.addEventListener(
      'timeupdate',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        const pos = Number.isFinite(el.currentTime) ? Math.round(el.currentTime * 1000) : 0;
        const dur = Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0;
        if (pos > 0) {
          deck.lastKnownPositionMs = pos;
        }
        if (!this.lowPowerRenderBypass) {
          this.notifyPositionListeners(pos, dur, false);
          this.callbacks.onTimeUpdate?.(pos, dur);
        }
        this.evaluateDeckTransitions(deck, pos, dur);
      },
      sig,
    );

    el.addEventListener(
      'ended',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        const standby = this.getStandbyDeck();
        if (
          !this.crossfadeActive &&
          standby.isPrebuffered &&
          standby.trackKey &&
          (standby.readyForHandoff || standby.el.readyState >= 2)
        ) {
          this.promoteStandbyDeck(0);
          return;
        }
        this.callbacks.onBufferingChange?.(false);
        this.callbacks.onEnded?.();
      },
      sig,
    );

    el.addEventListener(
      'waiting',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.scheduleBufferingHint(deck.sessionId);
      },
      sig,
    );

    el.addEventListener(
      'stalled',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        if (!el.paused && el.readyState < 3) {
          this.scheduleBufferingHint(deck.sessionId);
        }
      },
      sig,
    );

    el.addEventListener(
      'seeked',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.clearBufferingDebounce();
        this.restoreSeekGain(0.014);
        const pos = Number.isFinite(el.currentTime) ? Math.round(el.currentTime * 1000) : 0;
        const dur = Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0;
        deck.lastKnownPositionMs = pos;
        this.callbacks.onBufferingChange?.(false);
        this.notifyPositionListeners(pos, dur, true);
        if (!this.lowPowerRenderBypass) {
          this.callbacks.onTimeUpdate?.(pos, dur);
        }
        this.callbacks.onStateHint?.(el.paused ? 'paused' : 'playing');
      },
      sig,
    );

    el.addEventListener(
      'playing',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.clearBufferingDebounce();
        this.cancelIdleSuspend();
        this.restoreSeekGain(0.014);
        deck.retryAttempt = 0;
        this.callbacks.onBufferingChange?.(false);
        this.callbacks.onStateHint?.('playing');
      },
      sig,
    );

    el.addEventListener(
      'pause',
      () => {
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.clearBufferingDebounce();
        if (!el.ended) {
          this.callbacks.onStateHint?.('paused');
        }
      },
      sig,
    );

    el.addEventListener(
      'canplay',
      () => {
        if (deck.isPrebuffered && deck.sessionId === 0) {
          deck.readyForHandoff = true;
          return;
        }
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.clearBufferingDebounce();
        this.callbacks.onBufferingChange?.(false);
      },
      sig,
    );

    const emitMetadataDuration = () => {
      if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        const pos =
          el.paused && el.currentTime === 0 && deck.lastKnownPositionMs > 0
            ? deck.lastKnownPositionMs
            : Number.isFinite(el.currentTime)
              ? Math.round(el.currentTime * 1000)
              : 0;
        const dur = Math.round(el.duration * 1000);
        // One-shot metadata hydration must run even when unfocused/low-power so
        // restored paused tracks always hydrate durationMs and unlock seeking.
        this.notifyPositionListeners(pos, dur, true);
        this.callbacks.onTimeUpdate?.(pos, dur);
      }
    };

    el.addEventListener('loadedmetadata', emitMetadataDuration, sig);
    el.addEventListener('durationchange', emitMetadataDuration, sig);

    el.addEventListener(
      'loadeddata',
      () => {
        if (deck.isPrebuffered && deck.sessionId === 0) {
          deck.readyForHandoff = true;
          return;
        }
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;
        this.clearBufferingDebounce();
        this.callbacks.onBufferingChange?.(false);
      },
      sig,
    );

    el.addEventListener(
      'error',
      () => {
        if (!el.getAttribute('src')) return;
        // Quietly clear failed standby pre-buffer without disturbing active playback
        if (deck.isPrebuffered && deck.sessionId === 0) {
          deck.isPrebuffered = false;
          deck.readyForHandoff = false;
          return;
        }
        if (deck.sessionId === 0 || deck.sessionId !== this.activeSessionId) return;

        const mediaErr = el.error;
        if (!mediaErr || mediaErr.code === MediaError.MEDIA_ERR_ABORTED) return;

        this.handleActiveDeckError(deck, mediaErr);
      },
      sig,
    );

    return deck;
  }

  private ensureGraph(): Record<DeckId, AudioDeck> {
    if (!this.decks) {
      this.decks = {
        A: this.createDeck('A'),
        B: this.createDeck('B'),
      };
    }

    this.attachMediaDeviceListener();

    if (!this.ctx && typeof window !== 'undefined') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

      if (AudioCtx) {
        let ctx: AudioContext;
        try {
          ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'playback' });
        } catch (err) {
          this.emitDiagnostic({
            stage: 'audio-context',
            level: 'warn',
            message: `48kHz AudioContext fallback: ${err instanceof Error ? err.message : String(err)}`,
            playbackSessionId: this.activeSessionId,
          });
          ctx = new AudioCtx();
        }

        const mixBus = ctx.createGain();
        mixBus.gain.value = 1;

        const eqPreAmpGain = ctx.createGain();
        eqPreAmpGain.gain.value = 1;

        const postEqNode = ctx.createGain();
        postEqNode.gain.value = 1;

        const filters: BiquadFilterNode[] = EQ_BAND_FREQUENCIES.map((freq, idx) => {
          const filter = ctx.createBiquadFilter();
          filter.frequency.value = freq;
          if (idx === 0) {
            filter.type = 'lowshelf';
          } else if (idx === EQ_BAND_FREQUENCIES.length - 1) {
            filter.type = 'highshelf';
          } else {
            filter.type = 'peaking';
            filter.Q.value = 1.4;
          }
          filter.gain.value = 0;
          return filter;
        });

        const masterVolumeGain = ctx.createGain();
        masterVolumeGain.gain.value = this.volumeToGain(this.targetVolume);

        // Parallel studio room reverb bus — lazily created & disconnected when Reverb is off
        const reverbDryGain = ctx.createGain();
        reverbDryGain.gain.value = this.speedFx.reverbEnabled ? 0.86 : 1.0;

        const reverbWetGain = ctx.createGain();
        reverbWetGain.gain.value = this.speedFx.reverbEnabled ? 0.32 : 0.0;

        // -1 dBTP soft-knee limiter to prevent digital clipping
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1.5;
        limiter.knee.value = 6;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.08;

        for (const deck of [this.decks.A, this.decks.B]) {
          const source = ctx.createMediaElementSource(deck.el);
          const deckGain = ctx.createGain();
          deckGain.gain.value = deck.id === this.activeDeckId ? 1 : 0;
          source.connect(deckGain);
          deckGain.connect(mixBus);
          deck.source = source;
          deck.gainNode = deckGain;
        }

        // Pre-chain the 15 biquad nodes internally; connect into main graph ONLY when non-flat
        for (let i = 0; i < filters.length - 1; i += 1) {
          filters[i]!.connect(filters[i + 1]!);
        }
        mixBus.connect(eqPreAmpGain);
        const flatEq = isEqFlat(this.pendingEqBands);
        if (flatEq) {
          eqPreAmpGain.connect(postEqNode);
        } else {
          eqPreAmpGain.connect(filters[0]!);
          filters[filters.length - 1]!.connect(postEqNode);
        }
        postEqNode.connect(reverbDryGain);
        reverbDryGain.connect(masterVolumeGain);

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.82;

        masterVolumeGain.connect(limiter);
        limiter.connect(analyser);
        analyser.connect(ctx.destination);

        this.ctx = ctx;
        this.attachContextStateListener(ctx);
        this.mixBus = mixBus;
        this.eqPreAmpGain = eqPreAmpGain;
        this.postEqNode = postEqNode;
        this.eqFilters = filters;
        this.eqBypassed = flatEq;
        this.reverbDryGain = reverbDryGain;
        this.reverbWetGain = reverbWetGain;
        this.convolverNode = null;
        this.reverbConnected = false;
        this.masterVolumeGain = masterVolumeGain;
        this.limiter = limiter;
        this.analyser = analyser;
        this.analyserBuffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));

        if (this.speedFx.reverbEnabled) {
          this.applyReverbMix();
        }
        if (!shouldBypassPitchWorklet(this.speedFx)) {
          void this.loadPitchShifterWorklet(ctx, mixBus, eqPreAmpGain);
        }

        if (this.pendingEqBands.length > 0) {
          this.setEqBands(this.pendingEqBands);
        }
        if (this.outputDeviceId !== 'default') {
          void this.setOutputDevice(this.outputDeviceId);
        }
      }
    }

    return this.decks;
  }

  private clearTimer(ref: 'pauseTimer' | 'crossfadeCleanupTimer' | 'recoveryTimer'): void {
    const id = this[ref];
    if (id !== null) {
      window.clearTimeout(id);
      this[ref] = null;
    }
  }

  private clearBufferingDebounce(): void {
    if (this.bufferingDebounceTimer !== null) {
      globalThis.clearTimeout(this.bufferingDebounceTimer);
      this.bufferingDebounceTimer = null;
    }
  }

  private scheduleBufferingHint(sessionId: number): void {
    if (this.bufferingDebounceTimer !== null) return;
    this.bufferingDebounceTimer = globalThis.setTimeout(() => {
      this.bufferingDebounceTimer = null;
      if (sessionId !== this.activeSessionId || !this.decks) return;
      const active = this.decks[this.activeDeckId];
      if (!active || active.sessionId !== sessionId) return;
      if (!active.el.paused && active.el.readyState < 3) {
        this.callbacks.onBufferingChange?.(true);
        this.callbacks.onStateHint?.('buffering');
      }
    }, BUFFERING_DEBOUNCE_MS);
  }

  private clearSeekRestoreTimer(): void {
    if (this.seekRestoreTimer !== null) {
      globalThis.clearTimeout(this.seekRestoreTimer);
      this.seekRestoreTimer = null;
    }
  }

  private restoreSeekGain(rampSec = 0.014): void {
    this.clearSeekRestoreTimer();
    if (!this.seekGainDimmed) return;
    this.seekGainDimmed = false;
    if (!this.ctx || !this.mixBus) return;
    const now = this.ctx.currentTime;
    const current = Number.isFinite(this.mixBus.gain.value) ? this.mixBus.gain.value : 0.001;
    this.mixBus.gain.cancelScheduledValues(now);
    this.mixBus.gain.setValueAtTime(Math.max(0.001, current), now);
    this.mixBus.gain.linearRampToValueAtTime(1, now + Math.max(0.005, rampSec));
  }

  private clearDeckPendingSeek(deck: AudioDeck): void {
    if (deck.pendingSeekCleanup) {
      deck.pendingSeekCleanup();
      deck.pendingSeekCleanup = null;
    }
  }

  private resetDeckElement(deck: AudioDeck): void {
    this.clearDeckPendingSeek(deck);
    deck.sessionId = 0;
    deck.isPrebuffered = false;
    deck.readyForHandoff = false;
    deck.trackKey = null;
    deck.loudnessDb = null;
    deck.resolveRetryUrl = null;
    deck.retryAttempt = 0;
    deck.lastKnownPositionMs = 0;
    deck.el.pause();
    deck.el.removeAttribute('src');
    deck.el.load();
    if (this.ctx && deck.gainNode) {
      const now = this.ctx.currentTime;
      deck.gainNode.gain.cancelScheduledValues(now);
      deck.gainNode.gain.setValueAtTime(0, now);
    }
  }

  private cancelCrossfade(): void {
    this.clearTimer('crossfadeCleanupTimer');
    const wasCrossfading = this.crossfadeActive;
    this.crossfadeActive = false;
    if (!this.decks) return;

    const standby = this.getStandbyDeck();
    if (wasCrossfading || standby.isPrebuffered || standby.el.getAttribute('src')) {
      this.resetDeckElement(standby);
    }

    if (wasCrossfading && this.ctx) {
      const active = this.getActiveDeck();
      if (active.gainNode) {
        const { gainLinear } = computeLoudnessGain(
          active.loudnessDb,
          this.loudnessEnabled,
          this.loudnessMode,
        );
        const now = this.ctx.currentTime;
        active.gainNode.gain.cancelScheduledValues(now);
        active.gainNode.gain.setValueAtTime(gainLinear, now);
      }
    }
  }

  private evaluateDeckTransitions(deck: AudioDeck, positionMs: number, durationMs: number): void {
    if (deck.el.paused || durationMs <= 3000) return;
    const prebufferWindowMs = Math.min(PREBUFFER_TRIGGER_MS, Math.floor(durationMs * 0.5));
    const remainingMs = Math.max(0, durationMs - positionMs);

    if (
      remainingMs <= prebufferWindowMs &&
      this.needNextRequestedForSession !== deck.sessionId
    ) {
      this.needNextRequestedForSession = deck.sessionId;
      this.callbacks.onNeedNextTrack?.();
    }

    if (this.crossfadeActive) return;

    const standby = this.getStandbyDeck();
    if (!standby.isPrebuffered || !standby.trackKey) return;
    const standbyReady = standby.readyForHandoff || standby.el.readyState >= 2;
    if (!standbyReady) return;

    if (this.crossfadeEnabled && this.crossfadeDurationSec > 0) {
      const effectiveFadeSec = Math.min(
        this.crossfadeDurationSec,
        Math.max(0.5, (durationMs / 1000) * 0.4),
      );
      if (remainingMs <= effectiveFadeSec * 1000) {
        this.promoteStandbyDeck(effectiveFadeSec);
      }
    } else if (remainingMs <= GAPLESS_HANDOFF_MS) {
      this.promoteStandbyDeck(0);
    }
  }

  private promoteStandbyDeck(fadeSec: number): void {
    if (!this.decks) return;
    const outgoing = this.getActiveDeck();
    const incoming = this.getStandbyDeck();
    const promotedTrackKey = incoming.trackKey;
    if (!promotedTrackKey) return;

    const nextSessionId = ++this.playbackSessionId;
    this.activeSessionId = nextSessionId;
    this.activeDeckId = incoming.id;

    // Detach outgoing deck from active session so its DOM events are ignored
    outgoing.sessionId = 0;
    this.clearDeckPendingSeek(outgoing);

    incoming.sessionId = nextSessionId;
    incoming.isPrebuffered = false;
    incoming.readyForHandoff = false;
    incoming.retryAttempt = 0;
    incoming.lastKnownPositionMs = 0;

    this.applyFilterPresetsToElement(incoming.el);

    const outgoingLufs = computeLoudnessGain(
      outgoing.loudnessDb,
      this.loudnessEnabled,
      this.loudnessMode,
    ).gainLinear;
    const incomingLufs = computeLoudnessGain(
      incoming.loudnessDb,
      this.loudnessEnabled,
      this.loudnessMode,
    ).gainLinear;

    if (fadeSec > 0 && this.ctx && outgoing.gainNode && incoming.gainNode) {
      this.crossfadeActive = true;
      const now = this.ctx.currentTime;
      const { outCurve, inCurve } = buildEqualPowerCurves(CROSSFADE_CURVE_SAMPLES);
      const scaledOut = new Float32Array(outCurve.length);
      const scaledIn = new Float32Array(inCurve.length);
      for (let i = 0; i < outCurve.length; i++) {
        scaledOut[i] = outCurve[i] * outgoingLufs;
        scaledIn[i] = inCurve[i] * incomingLufs;
      }

      outgoing.gainNode.gain.cancelScheduledValues(now);
      outgoing.gainNode.gain.setValueCurveAtTime(scaledOut, now, fadeSec);

      incoming.gainNode.gain.cancelScheduledValues(now);
      incoming.gainNode.gain.setValueCurveAtTime(scaledIn, now, fadeSec);

      this.emitDiagnostic({
        stage: 'crossfade',
        level: 'info',
        message: `Equal-power crossfade (${fadeSec.toFixed(1)}s) Deck ${outgoing.id} -> Deck ${incoming.id}`,
        playbackSessionId: nextSessionId,
        trackId: promotedTrackKey,
        sampleRate: this.ctx.sampleRate,
      });

      this.clearTimer('crossfadeCleanupTimer');
      this.crossfadeCleanupTimer = window.setTimeout(() => {
        this.crossfadeCleanupTimer = null;
        if (nextSessionId !== this.activeSessionId) return;
        this.crossfadeActive = false;
        this.resetDeckElement(outgoing);
      }, Math.round(fadeSec * 1000) + 120);
    } else {
      this.crossfadeActive = false;
      if (this.ctx && incoming.gainNode) {
        const now = this.ctx.currentTime;
        incoming.gainNode.gain.cancelScheduledValues(now);
        incoming.gainNode.gain.setValueAtTime(incomingLufs, now);
      }
      this.resetDeckElement(outgoing);
    }

    // Ensure master gain is at target volume
    if (this.ctx && this.masterVolumeGain) {
      const now = this.ctx.currentTime;
      this.masterVolumeGain.gain.cancelScheduledValues(now);
      this.masterVolumeGain.gain.setValueAtTime(this.volumeToGain(this.targetVolume), now);
    }

    void incoming.el.play().catch((err) => {
      if (incoming.sessionId !== this.activeSessionId) return;
      this.callbacks.onError?.(
        err instanceof Error ? err.message : 'Failed to start crossfaded track',
      );
    });

    this.callbacks.onBufferingChange?.(false);
    this.callbacks.onCrossfadePromoted?.(promotedTrackKey);
  }

  private handleActiveDeckError(deck: AudioDeck, mediaErr: MediaError): void {
    const capturedSessionId = deck.sessionId;
    const stage: 'decode' | 'demux' =
      mediaErr.code === MediaError.MEDIA_ERR_DECODE ? 'decode' : 'demux';
    const detail = mediaErr.message?.trim();
    const message = detail || `Audio playback error (code ${mediaErr.code})`;
    const bufferedRanges = readBufferedRanges(deck.el);
    const nextAttempt = deck.retryAttempt + 1;

    const canRetry =
      (mediaErr.code === MediaError.MEDIA_ERR_NETWORK ||
        mediaErr.code === MediaError.MEDIA_ERR_DECODE ||
        mediaErr.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) &&
      deck.retryAttempt < RETRY_DELAYS_MS.length;

    this.emitDiagnostic({
      stage,
      level: canRetry ? 'warn' : 'error',
      message,
      playbackSessionId: capturedSessionId,
      mediaErrorCode: mediaErr.code,
      positionMs: deck.lastKnownPositionMs,
      bufferedRanges,
      trackId: deck.trackKey,
      attempt: nextAttempt,
      sampleRate: this.ctx?.sampleRate ?? null,
    });

    if (canRetry) {
      deck.retryAttempt = nextAttempt;
      const delayMs = RETRY_DELAYS_MS[nextAttempt - 1] ?? 900;
      const resumePositionSec = Math.max(0, (deck.lastKnownPositionMs - 300) / 1000);
      const preferAltFormat = nextAttempt >= 2;

      this.callbacks.onBufferingChange?.(true);
      this.clearTimer('recoveryTimer');
      this.recoveryTimer = window.setTimeout(() => {
        this.recoveryTimer = null;
        if (capturedSessionId !== this.activeSessionId || deck.sessionId !== capturedSessionId) {
          return;
        }

        const retryUrl = deck.resolveRetryUrl
          ? deck.resolveRetryUrl(nextAttempt, preferAltFormat)
          : deck.el.src;

        if (!retryUrl) {
          this.callbacks.onBufferingChange?.(false);
          this.callbacks.onError?.(message);
          return;
        }

        this.emitDiagnostic({
          stage: 'recovery',
          level: 'info',
          message: `Self-healing attempt ${nextAttempt} (${preferAltFormat ? 'alt-codec' : 'refresh'}) resuming at ${Math.round(resumePositionSec * 1000)}ms`,
          playbackSessionId: capturedSessionId,
          mediaErrorCode: mediaErr.code,
          positionMs: Math.round(resumePositionSec * 1000),
          trackId: deck.trackKey,
          attempt: nextAttempt,
          sampleRate: this.ctx?.sampleRate ?? null,
        });

        this.clearDeckPendingSeek(deck);
        deck.el.pause();
        deck.el.src = retryUrl;
        deck.el.load();
        this.applyFilterPresetsToElement(deck.el);

        let seekApplied = false;
        const onReadyForResume = () => {
          if (seekApplied) return;
          seekApplied = true;
          this.clearDeckPendingSeek(deck);
          if (capturedSessionId !== this.activeSessionId || deck.sessionId !== capturedSessionId) {
            return;
          }
          if (resumePositionSec > 0) {
            try {
              if (Number.isFinite(deck.el.duration) && deck.el.duration > 0) {
                deck.el.currentTime = Math.min(resumePositionSec, Math.max(0, deck.el.duration - 0.5));
              } else {
                deck.el.currentTime = resumePositionSec;
              }
            } catch {
              // Ignore seek errors on non-seekable streams
            }
          }
          void deck.el.play().catch(() => {
            // Subsequent error event or final failure will surface if unrecoverable
          });
        };

        deck.el.addEventListener('loadedmetadata', onReadyForResume);
        deck.el.addEventListener('canplay', onReadyForResume);
        deck.pendingSeekCleanup = () => {
          deck.el.removeEventListener('loadedmetadata', onReadyForResume);
          deck.el.removeEventListener('canplay', onReadyForResume);
        };
      }, delayMs);

      return;
    }

    this.callbacks.onBufferingChange?.(false);
    this.callbacks.onError?.(message);
  }

  private volumeToGain(volume: number): number {
    return volumeToPerceptualGain(volume);
  }

  private rampParam(param: AudioParam | null, targetValue: number, durationSec: number): void {
    if (!this.ctx || !param) return;
    const now = this.ctx.currentTime;
    param.cancelScheduledValues(now);
    const current = Number.isFinite(param.value) ? param.value : targetValue;
    param.setValueAtTime(current, now);
    if (!this.smoothRamp || durationSec <= 0) {
      param.setValueAtTime(targetValue, now);
      return;
    }
    if (targetValue > 0.0001 && current > 0.0001) {
      param.exponentialRampToValueAtTime(targetValue, now + durationSec);
    } else {
      param.linearRampToValueAtTime(targetValue, now + durationSec);
    }
  }

  private rampMasterGainTo(targetGain: number, durationSec: number): void {
    if (!this.ctx || !this.masterVolumeGain) {
      if (this.decks) {
        const active = this.decks[this.activeDeckId];
        active.el.volume = Math.max(0, Math.min(1, targetGain));
      }
      return;
    }
    this.rampParam(this.masterVolumeGain.gain, targetGain, durationSec);
  }

  private applyPlaybackRateToElement(el: HTMLAudioElement): void {
    let rate = this.speedFx.speed;
    let preserve = !this.speedFx.linkSpeedToPitch;

    // Legacy DSP presets only override when manual speed is neutral (1.00)
    if (Math.abs(this.speedFx.speed - 1.0) < 0.005) {
      if (this.activeFilterPresets.includes('nightcore')) {
        rate = 1.22;
        preserve = false;
      } else if (this.activeFilterPresets.includes('slowed')) {
        rate = 0.85;
        preserve = false;
      } else if (this.activeFilterPresets.includes('vaporwave')) {
        rate = 0.82;
        preserve = false;
      }
    }

    el.playbackRate = clampSpeed(rate);
    (el as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = preserve;
  }

  private applyFilterPresetsToElement(el: HTMLAudioElement): void {
    this.applyPlaybackRateToElement(el);
  }

  prebufferNext(
    trackKey: string,
    streamUrl: string,
    loudnessDb?: number | null,
    resolveRetryUrl?: ResolveRetryUrlFn,
  ): void {
    this.ensureGraph();
    if (this.crossfadeActive) return;

    const standby = this.getStandbyDeck();
    if (standby.isPrebuffered && standby.trackKey === trackKey && standby.el.src === streamUrl) {
      return;
    }

    this.resetDeckElement(standby);
    standby.trackKey = trackKey;
    standby.loudnessDb = typeof loudnessDb === 'number' && Number.isFinite(loudnessDb) ? loudnessDb : null;
    standby.resolveRetryUrl = resolveRetryUrl ?? null;
    standby.isPrebuffered = true;
    standby.readyForHandoff = false;
    standby.sessionId = 0;

    standby.el.src = streamUrl;
    standby.el.load();
  }

  async loadAndPlay(streamUrl: string, options: LoadAndPlayOptions = {}): Promise<void> {
    const sessionId = ++this.playbackSessionId;
    this.activeSessionId = sessionId;
    this.clearTimer('pauseTimer');
    this.clearTimer('recoveryTimer');
    this.clearBufferingDebounce();
    this.restoreSeekGain(0.005);
    this.cancelCrossfade();

    this.ensureGraph();
    if (this.ctx && this.isContextSuspendedOrInterrupted(this.ctx)) {
      await this.ctx.resume().catch(() => undefined);
    }
    if (sessionId !== this.activeSessionId) return;

    const active = this.getActiveDeck();
    this.clearDeckPendingSeek(active);

    active.sessionId = sessionId;
    active.trackKey = options.trackKey ?? null;
    active.loudnessDb =
      typeof options.loudnessDb === 'number' && Number.isFinite(options.loudnessDb)
        ? options.loudnessDb
        : null;
    active.resolveRetryUrl = options.resolveRetryUrl ?? null;
    active.retryAttempt = 0;
    active.isPrebuffered = false;
    active.readyForHandoff = false;
    active.lastKnownPositionMs = 0;

    this.callbacks.onBufferingChange?.(true);

    // Cleanly reset Chromium's media demuxer before loading a new track
    active.el.pause();
    active.el.src = streamUrl;
    active.el.load();
    this.applyFilterPresetsToElement(active.el);

    if (this.ctx && active.gainNode) {
      const { gainLinear } = computeLoudnessGain(
        active.loudnessDb,
        this.loudnessEnabled,
        this.loudnessMode,
      );
      const now = this.ctx.currentTime;
      active.gainNode.gain.cancelScheduledValues(now);
      active.gainNode.gain.setValueAtTime(gainLinear, now);
    }

    if (this.ctx && this.masterVolumeGain && this.smoothRamp) {
      const now = this.ctx.currentTime;
      this.masterVolumeGain.gain.cancelScheduledValues(now);
      this.masterVolumeGain.gain.setValueAtTime(0.001, now);
    }

    try {
      await active.el.play();
    } catch (err) {
      if (sessionId !== this.activeSessionId) return;
      throw err;
    }
    if (sessionId !== this.activeSessionId) return;

    this.callbacks.onBufferingChange?.(false);
    this.rampMasterGainTo(this.volumeToGain(this.targetVolume), 0.08);
  }

  /**
   * Loads a stream onto the active deck and seeks to `positionMs` WITHOUT starting playback.
   * Used for session restore so the user can press Play to resume from the exact saved timestamp.
   */
  async loadPausedAt(
    streamUrl: string,
    positionMs: number,
    options: LoadAndPlayOptions = {},
  ): Promise<void> {
    const sessionId = ++this.playbackSessionId;
    this.activeSessionId = sessionId;
    this.clearTimer('pauseTimer');
    this.clearTimer('recoveryTimer');
    this.clearBufferingDebounce();
    this.restoreSeekGain(0.005);
    this.cancelCrossfade();

    this.ensureGraph();
    const active = this.getActiveDeck();
    this.clearDeckPendingSeek(active);

    const safePosMs = Number.isFinite(positionMs) ? Math.max(0, Math.round(positionMs)) : 0;
    active.sessionId = sessionId;
    active.trackKey = options.trackKey ?? null;
    active.loudnessDb =
      typeof options.loudnessDb === 'number' && Number.isFinite(options.loudnessDb)
        ? options.loudnessDb
        : null;
    active.resolveRetryUrl = options.resolveRetryUrl ?? null;
    active.retryAttempt = 0;
    active.isPrebuffered = false;
    active.readyForHandoff = false;
    active.lastKnownPositionMs = safePosMs;

    active.el.pause();
    active.el.src = streamUrl;
    active.el.load();
    this.applyFilterPresetsToElement(active.el);

    if (this.ctx && active.gainNode) {
      const { gainLinear } = computeLoudnessGain(
        active.loudnessDb,
        this.loudnessEnabled,
        this.loudnessMode,
      );
      const now = this.ctx.currentTime;
      active.gainNode.gain.cancelScheduledValues(now);
      active.gainNode.gain.setValueAtTime(gainLinear, now);
    }

    if (safePosMs > 0) {
      const targetSec = safePosMs / 1000;
      const applySeek = () => {
        this.clearDeckPendingSeek(active);
        if (sessionId !== this.activeSessionId || active.sessionId !== sessionId) return;
        try {
          if (Number.isFinite(active.el.duration) && active.el.duration > 0) {
            active.el.currentTime = Math.min(targetSec, Math.max(0, active.el.duration - 0.5));
          } else {
            active.el.currentTime = targetSec;
          }
        } catch {
          // Ignore seek errors on non-seekable streams
        }
      };
      active.el.addEventListener('loadedmetadata', applySeek);
      active.pendingSeekCleanup = () => {
        active.el.removeEventListener('loadedmetadata', applySeek);
      };
    }

    this.callbacks.onBufferingChange?.(false);
  }

  /**
   * Zero-allocation normalized RMS audio amplitude in [0, 1] for UI visualizers (e.g., water wave).
   * Returns 0 when paused, idle, or in low-power background mode.
   */
  getAmplitude(): number {
    if (
      this.lowPowerRenderBypass ||
      !this.analyser ||
      !this.analyserBuffer ||
      !this.ctx ||
      this.ctx.state !== 'running' ||
      !this.decks
    ) {
      return 0;
    }
    const active = this.decks[this.activeDeckId];
    if (active.el.paused || active.el.ended) return 0;

    this.analyser.getByteTimeDomainData(this.analyserBuffer);
    let sumSq = 0;
    const len = this.analyserBuffer.length;
    for (let i = 0; i < len; i++) {
      const norm = (this.analyserBuffer[i] - 128) / 128;
      sumSq += norm * norm;
    }
    const rms = Math.sqrt(sumSq / len);
    return Math.min(1, rms * 2.4);
  }

  /**
   * Releases all timers, DOM listeners, AudioNodes, and closes AudioContext cleanly.
   */
  destroy(): void {
    ++this.lifecycleGeneration;
    ++this.outputDeviceSeq;
    this.pendingDeviceChangeRecovery = false;
    this.recoveryInFlight = null;
    this.stop();
    this.detachDeviceRecoveryListeners();
    if (this.decks) {
      for (const deck of [this.decks.A, this.decks.B]) {
        deck.listenerAbort.abort();
        try {
          deck.source?.disconnect();
          deck.gainNode?.disconnect();
        } catch {
          // Ignore already disconnected nodes
        }
      }
      this.decks = null;
    }
    try {
      this.mixBus?.disconnect();
      this.pitchWorkletNode?.disconnect();
      this.eqPreAmpGain?.disconnect();
      this.postEqNode?.disconnect();
      for (const f of this.eqFilters) f.disconnect();
      this.reverbDryGain?.disconnect();
      this.reverbWetGain?.disconnect();
      this.convolverNode?.disconnect();
      this.masterVolumeGain?.disconnect();
      this.limiter?.disconnect();
      this.analyser?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown
    }
    this.cancelIdleSuspend();
    this.mixBus = null;
    this.pitchWorkletNode = null;
    this.pitchWorkletConnected = false;
    this.eqPreAmpGain = null;
    this.postEqNode = null;
    this.eqFilters = [];
    this.eqBypassed = true;
    this.reverbDryGain = null;
    this.reverbWetGain = null;
    this.convolverNode = null;
    this.reverbConnected = false;
    this.masterVolumeGain = null;
    this.limiter = null;
    this.analyser = null;
    this.analyserBuffer = null;

    if (this.ctx) {
      const ctxToClose = this.ctx;
      this.ctx = null;
      void ctxToClose.close().catch(() => undefined);
    }
  }

  pause(): void {
    if (!this.decks) return;
    const active = this.getActiveDeck();
    if (active.el.paused) return;

    const capturedSessionId = this.activeSessionId;
    this.clearTimer('pauseTimer');

    if (this.smoothRamp && this.ctx && this.masterVolumeGain) {
      this.rampMasterGainTo(0.0001, 0.18);
      this.pauseTimer = window.setTimeout(() => {
        this.pauseTimer = null;
        if (capturedSessionId !== this.activeSessionId) return;
        active.el.pause();
        this.scheduleIdleSuspend();
      }, 185);
    } else {
      active.el.pause();
      this.scheduleIdleSuspend();
    }
  }

  async resume(): Promise<void> {
    if (!this.decks) return;
    this.cancelIdleSuspend();
    const active = this.getActiveDeck();
    const capturedSessionId = this.activeSessionId;
    this.clearTimer('pauseTimer');

    if (this.ctx && this.isContextSuspendedOrInterrupted(this.ctx)) {
      await this.ctx.resume().catch(() => undefined);
    }
    if (capturedSessionId !== this.activeSessionId) return;

    if (this.ctx && this.masterVolumeGain && this.smoothRamp) {
      const now = this.ctx.currentTime;
      this.masterVolumeGain.gain.cancelScheduledValues(now);
      this.masterVolumeGain.gain.setValueAtTime(0.001, now);
    }
    await active.el.play();
    if (capturedSessionId !== this.activeSessionId) return;

    this.rampMasterGainTo(this.volumeToGain(this.targetVolume), 0.18);
  }

  stop(): void {
    ++this.playbackSessionId;
    this.activeSessionId = 0;
    this.clearTimer('pauseTimer');
    this.clearTimer('recoveryTimer');
    this.clearBufferingDebounce();
    this.restoreSeekGain(0.005);
    this.cancelCrossfade();
    if (!this.decks) return;

    this.resetDeckElement(this.decks.A);
    this.resetDeckElement(this.decks.B);
    this.scheduleIdleSuspend();
    this.callbacks.onBufferingChange?.(false);
  }

  seek(positionMs: number): void {
    if (!this.decks) return;
    this.cancelCrossfade();
    this.clearBufferingDebounce();
    const active = this.getActiveDeck();
    const sec = Math.max(0, positionMs / 1000);

    // Imperceptible 6ms micro-declick envelope on mixBus while actively playing
    if (!active.el.paused && this.ctx && this.mixBus) {
      const now = this.ctx.currentTime;
      const current = Number.isFinite(this.mixBus.gain.value) ? this.mixBus.gain.value : 1;
      this.mixBus.gain.cancelScheduledValues(now);
      this.mixBus.gain.setValueAtTime(current, now);
      this.mixBus.gain.linearRampToValueAtTime(0.001, now + 0.006);
      this.seekGainDimmed = true;
      this.clearSeekRestoreTimer();
      this.seekRestoreTimer = globalThis.setTimeout(() => {
        this.restoreSeekGain(0.014);
      }, SEEK_RESTORE_FALLBACK_MS);
    }

    if (Number.isFinite(active.el.duration) && active.el.duration > 0) {
      active.el.currentTime = Math.min(sec, active.el.duration);
    } else {
      active.el.currentTime = sec;
    }
    active.lastKnownPositionMs = Math.round(active.el.currentTime * 1000);
    this.notifyPositionListeners(active.lastKnownPositionMs, this.getDurationMs(), true);
    // Allow pre-buffer re-check if seeking back earlier in track
    if (
      Number.isFinite(active.el.duration) &&
      active.el.duration * 1000 - active.lastKnownPositionMs > PREBUFFER_TRIGGER_MS
    ) {
      if (this.needNextRequestedForSession === active.sessionId) {
        this.needNextRequestedForSession = 0;
      }
    }
  }

  setVolume(volume: number, immediate = false): void {
    this.targetVolume = Math.max(0, Math.min(150, Math.round(volume)));
    this.rampMasterGainTo(this.volumeToGain(this.targetVolume), immediate ? 0 : 0.18);
  }

  setEqBands(bands: EqualizerBand[]): void {
    this.pendingEqBands = bands;
    const { preAmpDb, preAmpLinear } = computeEqHeadroomDb(bands);
    this.eqHeadroomDb = preAmpDb;

    if (this.eqPreAmpGain) {
      this.rampParam(this.eqPreAmpGain.gain, preAmpLinear, 0.06);
    }

    if (this.eqFilters.length === 0) return;
    this.updateEqGraphBypass(isEqFlat(bands));
    const now = this.ctx?.currentTime ?? 0;
    for (const b of bands) {
      const node = this.eqFilters[b.band];
      if (!node) continue;
      const targetDb = bandGainToDb(b.gain);
      if (this.ctx) {
        // Linear ramp safely crosses negative/zero/positive dB without clicks or pops
        const current = Number.isFinite(node.gain.value) ? node.gain.value : targetDb;
        node.gain.cancelScheduledValues(now);
        node.gain.setValueAtTime(current, now);
        node.gain.linearRampToValueAtTime(targetDb, now + 0.045);
      } else {
        node.gain.value = targetDb;
      }
    }
  }

  setFilterPresets(presets: AudioFilterPreset[]): void {
    this.activeFilterPresets = [...presets];
    if (!this.decks) return;
    this.applyFilterPresetsToElement(this.getActiveDeck().el);
  }

  getPositionMs(): number {
    if (!this.decks) return 0;
    const active = this.decks[this.activeDeckId];
    if (!Number.isFinite(active.el.currentTime)) return 0;
    return Math.round(active.el.currentTime * 1000);
  }

  getDurationMs(): number {
    if (!this.decks) return 0;
    const active = this.decks[this.activeDeckId];
    if (!Number.isFinite(active.el.duration)) return 0;
    return Math.round(active.el.duration * 1000);
  }
}

export const localAudioEngine = new LocalAudioEngine();

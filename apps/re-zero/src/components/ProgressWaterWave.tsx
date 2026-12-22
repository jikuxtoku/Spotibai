import React, { useEffect, useRef } from 'react';
import { usePrefersReducedMotion } from '@/components/LiquidMorph';
import { animationScheduler } from '@/lib/animationScheduler';
import { localAudioEngine } from '@/lib/localAudioEngine';
import { useUiStore } from '@/store/useUiStore';

export interface ProgressWaterWaveProps {
  /** Normalized playback progress [0..1]. */
  progress: number;
  /** Optional mutable progress ref for zero-re-render scrubbing/playback updates. */
  externalProgressRef?: React.MutableRefObject<number>;
  /** Whether audio is actively playing (calms down and stops rAF when false). */
  isPlaying: boolean;
  /** Primary wave stroke/fill RGB triplet (e.g. "34, 211, 238"). */
  accentRgb: string;
  /** Dark theme flag for contrast-appropriate alpha. */
  dark: boolean;
}

const WAVE_TASK_ID = 'progress-water-wave';
const WAVE_MAX_FPS = 30;
const WAVE_MAX_DPR = 1.5;

/**
 * Audio-reactive fluid water wave across the filled portion of the playback progress bar.
 * - Driven by shared `animationScheduler` capped at 30 FPS
 * - Backing-store DPR capped at 1.5x with coalesced `ResizeObserver`
 * - Cached `CanvasGradient` invalidated only on size/theme/accent change
 * - Stops completely (0 frames) when paused, hidden, unfocused, off-screen, or in Efficiency Mode
 */
export const ProgressWaterWave: React.FC<ProgressWaterWaveProps> = ({
  progress,
  externalProgressRef,
  isPlaying,
  accentRgb,
  dark,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const internalProgressRef = useRef(progress);
  const isPlayingRef = useRef(isPlaying);
  const accentRef = useRef(accentRgb);
  const darkRef = useRef(dark);
  const drawStaticRef = useRef<(() => void) | null>(null);

  internalProgressRef.current = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  isPlayingRef.current = isPlaying;
  accentRef.current = accentRgb;
  darkRef.current = dark;

  const isLowPowerMode = useUiStore((s) => s.isLowPowerMode);
  const performanceMode = useUiStore((s) => s.performanceMode);
  const efficiencyActive = useUiStore((s) => Boolean(s.efficiencyState?.active));
  const prefersReducedMotion = usePrefersReducedMotion();

  const animationsDisabled =
    isLowPowerMode || performanceMode || efficiencyActive || prefersReducedMotion;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = Math.min(WAVE_MAX_DPR, window.devicePixelRatio || 1);
    let phase = 0;
    let smoothAmp = isPlayingRef.current ? 0.25 : 0;
    let disposed = false;
    let inViewport = true;
    let resizePending = false;
    let cachedGrad: CanvasGradient | null = null;
    let cachedGradKey = '';

    const readProgress = () => {
      const raw = externalProgressRef ? externalProgressRef.current : internalProgressRef.current;
      return Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0));
    };

    const getFrontGradient = (rgb: string, isDark: boolean): CanvasGradient => {
      const key = `${height}|${rgb}|${isDark ? 'd' : 'l'}`;
      if (cachedGrad && cachedGradKey === key) return cachedGrad;
      const grad = ctx.createLinearGradient(0, Math.max(0, height * 0.62), 0, height);
      grad.addColorStop(0, `rgba(${rgb}, ${isDark ? 0.22 : 0.18})`);
      grad.addColorStop(1, `rgba(${rgb}, ${isDark ? 0.05 : 0.04})`);
      cachedGrad = grad;
      cachedGradKey = key;
      return grad;
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(WAVE_MAX_DPR, window.devicePixelRatio || 1);
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        cachedGrad = null;
        cachedGradKey = '';
      }
    };

    const drawFrame = (amp: number) => {
      if (width <= 1 || height <= 1) return;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const fillW = width * readProgress();
      if (fillW < 2) {
        ctx.restore();
        return;
      }

      ctx.beginPath();
      ctx.rect(0, 0, fillW, height);
      ctx.clip();

      const rgb = accentRef.current;
      const isDark = darkRef.current;

      if (amp <= 0.002) {
        // Ultra-cheap flat resting wash when paused/idle
        const baseY = height * 0.8;
        ctx.fillStyle = `rgba(${rgb}, ${isDark ? 0.12 : 0.10})`;
        ctx.fillRect(0, baseY, fillW, height - baseY);
        ctx.restore();
        return;
      }

      // Wave 1 (back, broader crest)
      const baseBackY = height * 0.72;
      const ampBack = (2.2 + amp * 6.5) * (isDark ? 1 : 0.85);
      const freqBack = (Math.PI * 2) / Math.max(140, width * 0.28);

      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= fillW + 8; x += 8) {
        const y =
          baseBackY +
          Math.sin(x * freqBack + phase * 0.85) * ampBack +
          Math.cos(x * freqBack * 0.45 - phase * 0.5) * (ampBack * 0.35);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(fillW, height);
      ctx.closePath();
      ctx.fillStyle = `rgba(${rgb}, ${isDark ? 0.12 : 0.10})`;
      ctx.fill();

      // Wave 2 (front, crisper liquid crest + subtle specular rim)
      const baseFrontY = height * 0.78;
      const ampFront = (1.6 + amp * 5.2) * (isDark ? 1 : 0.85);
      const freqFront = (Math.PI * 2) / Math.max(105, width * 0.2);

      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= fillW + 6; x += 6) {
        const y =
          baseFrontY +
          Math.sin(x * freqFront - phase * 1.35 + 1.2) * ampFront +
          Math.sin(x * freqFront * 1.9 + phase * 0.7) * (ampFront * 0.25);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(fillW, height);
      ctx.closePath();
      ctx.fillStyle = getFrontGradient(rgb, isDark);
      ctx.fill();

      // Subtle liquid highlight line along the front crest
      ctx.beginPath();
      for (let x = 0; x <= fillW + 6; x += 6) {
        const y =
          baseFrontY +
          Math.sin(x * freqFront - phase * 1.35 + 1.2) * ampFront +
          Math.sin(x * freqFront * 1.9 + phase * 0.7) * (ampFront * 0.25);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(${rgb}, ${isDark ? 0.38 : 0.30})`;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      ctx.restore();
    };

    drawStaticRef.current = () => drawFrame(animationsDisabled ? 0 : smoothAmp);

    let running = false;
    const stopLoop = () => {
      if (running) {
        running = false;
        animationScheduler.unregister(WAVE_TASK_ID);
      }
    };

    const startIfNeeded = () => {
      if (disposed) return;
      if (document.hidden || !inViewport || animationsDisabled) {
        stopLoop();
        drawFrame(0);
        return;
      }
      if (isPlayingRef.current || smoothAmp > 0.008) {
        if (!running) {
          running = true;
          animationScheduler.register(WAVE_TASK_ID, {
            maxFps: WAVE_MAX_FPS,
            onFrame: (_now, dtMs) => {
              if (disposed || document.hidden || !inViewport || animationsDisabled) {
                running = false;
                return false;
              }
              const dt = Math.min(0.05, Math.max(0.001, dtMs / 1000));
              const playing = isPlayingRef.current;
              const targetAmp = playing ? 0.16 + localAudioEngine.getAmplitude() * 0.84 : 0;
              const response = playing ? 10 : 5.5;
              smoothAmp += (targetAmp - smoothAmp) * (1 - Math.exp(-response * dt));

              const speed = 1.15 + smoothAmp * 2.1;
              phase = (phase + dt * speed) % (Math.PI * 200);

              drawFrame(smoothAmp);

              if (!playing && smoothAmp <= 0.008) {
                smoothAmp = 0;
                drawFrame(0);
                running = false;
                return false;
              }
              return true;
            },
          });
        }
      } else {
        drawFrame(0);
      }
    };

    resize();
    startIfNeeded();

    const ro = new ResizeObserver(() => {
      if (resizePending) return;
      resizePending = true;
      queueMicrotask(() => {
        resizePending = false;
        if (disposed) return;
        resize();
        if (!running) drawFrame(animationsDisabled ? 0 : smoothAmp);
      });
    });
    ro.observe(canvas);

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          inViewport = entries.some((e) => e.isIntersecting);
          if (!inViewport) {
            stopLoop();
          } else {
            startIfNeeded();
          }
        },
        { threshold: 0 },
      );
      io.observe(canvas);
    }

    const onVisChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startIfNeeded();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);

    return () => {
      disposed = true;
      drawStaticRef.current = null;
      stopLoop();
      ro.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [animationsDisabled, isPlaying, externalProgressRef]);

  // Redraw static resting wave when progress/theme changes while paused
  useEffect(() => {
    if (isPlaying && !animationsDisabled) return;
    drawStaticRef.current?.();
  }, [progress, accentRgb, dark, isPlaying, animationsDisabled]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
};

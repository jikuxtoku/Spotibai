import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { animationScheduler } from '@/lib/animationScheduler';
import {
  mapWheelInputDelta,
  snapToStep,
  stepSpringWheel,
} from '@/lib/smoothWheel';

export interface SmoothWheelControlOptions {
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  /** Throttle interval for committing audio parameter updates (default 50ms). */
  commitThrottleMs?: number;
  onCommit: (nextValue: number) => void;
}

/**
 * Provides buttery 60/120 FPS spring-inertia wheel/drag interaction for audio rulers and knobs:
 * - Visual `displayValue` glides continuously via requestAnimationFrame.
 * - Audio parameter commits (`onCommit`) are throttled (~20 Hz) during motion with a
 *   guaranteed final snapped commit on settle, preventing Web Audio flooding or clicks.
 * - Automatically cancels its rAF loop on settle, unmount, or hidden document.
 */
export function useSmoothWheelControl(options: SmoothWheelControlOptions) {
  const {
    value,
    min,
    max,
    step,
    defaultValue,
    commitThrottleMs = 50,
    onCommit,
  } = options;

  const taskId = `smooth-wheel:${useId()}`;
  const [displayValue, setDisplayValue] = useState<number>(value);
  const [isDragging, setIsDragging] = useState(false);

  const currentRef = useRef<number>(value);
  const targetRef = useRef<number>(value);
  const velocityRef = useRef<number>(0);
  const lastCommittedRef = useRef<number>(value);
  const lastCommitAtRef = useRef<number>(0);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const stopLoop = useCallback(() => {
    animationScheduler.unregister(taskId);
  }, [taskId]);

  const maybeCommit = useCallback(
    (candidate: number, force = false) => {
      const snapped = snapToStep(candidate, min, max, step, defaultValue);
      const now = performance.now();
      if (snapped === lastCommittedRef.current) return;
      if (!force && now - lastCommitAtRef.current < commitThrottleMs) return;
      lastCommittedRef.current = snapped;
      lastCommitAtRef.current = now;
      onCommitRef.current(snapped);
    },
    [min, max, step, defaultValue, commitThrottleMs],
  );

  const ensureLoop = useCallback(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      const snapped = snapToStep(targetRef.current, min, max, step, defaultValue);
      currentRef.current = snapped;
      targetRef.current = snapped;
      velocityRef.current = 0;
      setDisplayValue(snapped);
      maybeCommit(snapped, true);
      return;
    }

    animationScheduler.register(taskId, {
      allowInLowPower: true,
      onFrame: (_now, dt) => {
        const res = stepSpringWheel(currentRef.current, targetRef.current, velocityRef.current, dt, {
          min,
          max,
          stiffness: 280,
          damping: 31,
        });

        currentRef.current = res.value;
        velocityRef.current = res.velocity;
        setDisplayValue(res.value);
        maybeCommit(res.value, res.settled);

        if (res.settled) {
          const snapped = snapToStep(targetRef.current, min, max, step, defaultValue);
          targetRef.current = snapped;
          currentRef.current = snapped;
          setDisplayValue(snapped);
          maybeCommit(snapped, true);
          return false;
        }
        return true;
      },
    });
  }, [taskId, min, max, step, defaultValue, maybeCommit]);

  // Sync external value changes (e.g., preset pills, Reset, keyboard, -/+ buttons)
  useEffect(() => {
    if (Math.abs(value - lastCommittedRef.current) > 1e-4) {
      lastCommittedRef.current = value;
      targetRef.current = value;
      ensureLoop();
    }
  }, [value, ensureLoop]);

  // Cancel rAF loop cleanly on unmount or tab hide
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) {
        stopLoop();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      stopLoop();
    };
  }, [stopLoop]);

  const setImmediateTarget = useCallback(
    (nextRaw: number) => {
      const snapped = snapToStep(nextRaw, min, max, step, defaultValue);
      targetRef.current = snapped;
      ensureLoop();
    },
    [min, max, step, defaultValue, ensureLoop],
  );

  const nudgeByWheel = useCallback(
    (deltaX: number, deltaY: number, deltaMode: number) => {
      const signedPx = mapWheelInputDelta(deltaX, deltaY, deltaMode);
      if (signedPx === 0) return;

      // Scale ~100px mouse-wheel notch to 1 step; smooth trackpad micro-deltas accumulate continuously
      const deltaSteps = signedPx / 95;
      const nextRaw = Math.max(min, Math.min(max, targetRef.current + deltaSteps * step));
      targetRef.current = snapToStep(nextRaw, min, max, step, defaultValue);
      // Add subtle directional impulse for tactile momentum feel
      velocityRef.current += Math.sign(signedPx) * Math.min(Math.abs(deltaSteps), 2) * step * 4;
      ensureLoop();
    },
    [min, max, step, defaultValue, ensureLoop],
  );

  const startDrag = useCallback(() => {
    setIsDragging(true);
    velocityRef.current = 0;
  }, []);

  const updateDrag = useCallback(
    (nextRaw: number) => {
      const clamped = Math.max(min, Math.min(max, nextRaw));
      targetRef.current = clamped;
      ensureLoop();
    },
    [min, max, ensureLoop],
  );

  const endDrag = useCallback(() => {
    setIsDragging(false);
    targetRef.current = snapToStep(targetRef.current, min, max, step, defaultValue);
    ensureLoop();
  }, [min, max, step, defaultValue, ensureLoop]);

  return {
    displayValue,
    isDragging,
    setImmediateTarget,
    nudgeByWheel,
    startDrag,
    updateDrag,
    endDrag,
  };
}

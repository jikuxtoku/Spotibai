import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  getLiquidMorphConfig,
  type LiquidIntensity,
  type LiquidMorphOptions,
} from '@/lib/motionTokens';
import { useUiStore } from '@/store/useUiStore';

/**
 * Tracks OS `prefers-reduced-motion: reduce` and combines it with app-level
 * performance / low-power gaming mode so animations degrade cleanly to simple fades.
 */
export function usePrefersReducedMotion(): boolean {
  const perfOrLowPower = useUiStore(
    (s) => s.performanceMode || s.isLowPowerMode || Boolean(s.efficiencyState?.active),
  );
  const [osReduced, setOsReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setOsReduced(e.matches);
    setOsReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return osReduced || perfOrLowPower;
}

export function useLiquidMorph(options: Omit<LiquidMorphOptions, 'reducedMotion'> = {}) {
  const reduced = usePrefersReducedMotion();
  return useMemo(
    () =>
      getLiquidMorphConfig({
        intensity: options.intensity,
        duration: options.duration,
        reducedMotion: reduced,
      }),
    [options.intensity, options.duration, reduced],
  );
}

interface LiquidMorphViewProps {
  morphKey: string;
  intensity?: LiquidIntensity;
  duration?: number;
  className?: string;
  children: React.ReactNode;
}

/**
 * Interruption-safe Liquid Morph view/panel switcher.
 * Animates GPU-only properties (`transform`, `opacity`, `filter`) so rapid clicks
 * smoothly retarget without stacking animations or causing layout thrash.
 */
export const LiquidMorphView: React.FC<LiquidMorphViewProps> = ({
  morphKey,
  intensity = 'standard',
  duration,
  className = '',
  children,
}) => {
  const cfg = useLiquidMorph({ intensity, duration });
  const nodeRef = useRef<HTMLDivElement | null>(null);

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        ref={nodeRef}
        key={morphKey}
        initial={cfg.initial}
        animate={cfg.animate}
        exit={cfg.exit}
        transition={cfg.transition}
        onAnimationStart={() => {
          const el = nodeRef.current;
          if (!el || cfg.reduced) return;
          el.style.willChange = 'transform, opacity, filter';
        }}
        onAnimationComplete={() => {
          const el = nodeRef.current;
          if (!el) return;
          el.style.willChange = 'auto';
          el.style.filter = 'none';
        }}
        className={className}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
};

interface LiquidMorphPillProps {
  layoutId: string;
  intensity?: LiquidIntensity;
  className?: string;
}

/**
 * Shared-layout elastic active indicator pill that flows smoothly between tabs,
 * segmented controls, or Settings navigation items.
 */
export const LiquidMorphPill: React.FC<LiquidMorphPillProps> = ({
  layoutId,
  intensity = 'standard',
  className = '',
}) => {
  const cfg = useLiquidMorph({ intensity });

  if (cfg.reduced) {
    return (
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 rounded-inherit ${className}`}
      />
    );
  }

  return (
    <motion.span
      layoutId={layoutId}
      aria-hidden="true"
      transition={cfg.spring}
      className={`pointer-events-none absolute inset-0 ${className}`}
    />
  );
};

interface LiquidCollapseProps {
  open: boolean;
  intensity?: LiquidIntensity;
  className?: string;
  children: React.ReactNode;
}

/**
 * Interruption-safe collapsible section using Liquid Morph easing.
 * Used for collapsible EQ preset groups and expandable panels.
 */
export const LiquidCollapse: React.FC<LiquidCollapseProps> = ({
  open,
  intensity = 'subtle',
  className = '',
  children,
}) => {
  const cfg = useLiquidMorph({ intensity });

  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={cfg.reduced ? { opacity: 0 } : { height: 0, opacity: 0, scale: 0.985 }}
          animate={cfg.reduced ? { opacity: 1 } : { height: 'auto', opacity: 1, scale: 1 }}
          exit={cfg.reduced ? { opacity: 0 } : { height: 0, opacity: 0, scale: 0.985 }}
          transition={cfg.transition}
          className={`overflow-hidden origin-top ${className}`}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

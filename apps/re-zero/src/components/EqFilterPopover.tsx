import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  AUDIO_FILTER_PRESETS,
  AUDIOPHILE_EQ_PRESETS,
  EQ_BAND_FREQUENCIES,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  EQ_PRESET_CATEGORIES,
  createFlatEqBands,
  resolveEqPresetAlias,
  type AudioFilterPreset,
  type EqPresetCategory,
  type EqualizerBand,
} from '@kaijin-re-zero/shared';
import { ChevronDown, Minus, Plus, RotateCcw, X } from 'lucide-react';
import {
  PITCH_SEMITONES_MAX,
  PITCH_SEMITONES_MIN,
  SPEED_MAX,
  SPEED_MIN,
  bandGainToDb,
  clampPitchSemitones,
  clampSpeed,
  semitonesToSpeed,
  speedToSemitones,
} from '@/lib/audioDsp';
import {
  LiquidCollapse,
  LiquidMorphPill,
  LiquidMorphView,
  useLiquidMorph,
} from '@/components/LiquidMorph';
import { formatEqFrequency } from '@/lib/format';
import { useSmoothWheelControl } from '@/hooks/useSmoothWheelControl';
import { usePlayerStore } from '@/store/usePlayerStore';

type StudioTab = 'eq' | 'speed';

const SPEED_PRESETS = [0.8, 0.9, 1.0, 1.15, 1.25, 1.35] as const;

const FILTER_LABELS: Record<AudioFilterPreset, string> = {
  nightcore: 'Nightcore',
  slowed: 'Slowed',
  '8d': '8D Audio',
  karaoke: 'Karaoke',
  vaporwave: 'Vaporwave',
};

function normalizeBands(input: EqualizerBand[]): EqualizerBand[] {
  const base = createFlatEqBands();
  for (const item of input) {
    if (item.band >= 0 && item.band < base.length) {
      base[item.band] = {
        band: item.band,
        gain: Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, item.gain)),
      };
    }
  }
  return base;
}

interface VerticalEqFaderProps {
  band: number;
  freqHz: number;
  gain: number;
  onChange: (band: number, nextGain: number) => void;
}

const EQ_GROUPS_STORAGE_KEY = 'spotibai:eq-preset-groups:v1';

type EqGroupKey = EqPresetCategory | 'custom';

function loadExpandedEqGroups(): Record<EqGroupKey, boolean> {
  const defaults: Record<EqGroupKey, boolean> = {
    reference: true,
    tone: false,
    genre: false,
    custom: true,
  };
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(EQ_GROUPS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<EqGroupKey, boolean>>;
    return {
      reference: typeof parsed.reference === 'boolean' ? parsed.reference : defaults.reference,
      tone: typeof parsed.tone === 'boolean' ? parsed.tone : defaults.tone,
      genre: typeof parsed.genre === 'boolean' ? parsed.genre : defaults.genre,
      custom: typeof parsed.custom === 'boolean' ? parsed.custom : defaults.custom,
    };
  } catch {
    return defaults;
  }
}

const VerticalEqFader: React.FC<VerticalEqFaderProps> = React.memo(
  ({ band, freqHz, gain, onChange }) => {
    const trackRef = useRef<HTMLDivElement | null>(null);
    const draggingRef = useRef(false);
    const [activeDrag, setActiveDrag] = useState(false);

    const range = EQ_GAIN_MAX - EQ_GAIN_MIN;
    const zeroPercent = ((0 - EQ_GAIN_MIN) / range) * 100;
    const valuePercent = ((gain - EQ_GAIN_MIN) / range) * 100;
    const db = bandGainToDb(gain);
    const dbText = `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;

    const updateFromClientY = (clientY: number) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const raw = EQ_GAIN_MIN + ratio * range;
      const snapped = Math.abs(raw) < 0.02 ? 0 : Math.round(raw * 100) / 100;
      onChange(band, Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, snapped)));
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      draggingRef.current = true;
      setActiveDrag(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      updateFromClientY(e.clientY);
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      updateFromClientY(e.clientY);
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setActiveDrag(false);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
    };

    const fillBottom = Math.min(zeroPercent, valuePercent);
    const fillHeight = Math.abs(valuePercent - zeroPercent);

    return (
      <div className="group/fader relative flex flex-col items-center gap-1.5 select-none">
        {/* Crisp dB readout badge on hover or active drag */}
        <span
          className={`pointer-events-none absolute -top-5 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-[#111111] px-1.5 py-0.5 text-[9.5px] font-semibold tabular-nums text-white shadow-xs transition-opacity dark:bg-[#F5F5F7] dark:text-[#111111] ${
            activeDrag ? 'opacity-100' : 'opacity-0 group-hover/fader:opacity-100'
          }`}
        >
          {dbText}
        </span>

        <div
          ref={trackRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={() => onChange(band, 0)}
          title={`${formatEqFrequency(freqHz)}Hz: ${dbText} (double-click to reset)`}
          className="relative flex h-[112px] w-6 cursor-ns-resize items-center justify-center"
        >
          <div className="relative h-full w-1.5 overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.12]">
            <div
              className="absolute inset-x-0 h-[1px] bg-black/25 dark:bg-white/30"
              style={{ bottom: `${zeroPercent}%` }}
            />
            <div
              className="absolute inset-x-0 rounded-full bg-[#111111] transition-[bottom,height] duration-75 dark:bg-[#F5F5F7]"
              style={{
                bottom: `${fillBottom}%`,
                height: `${Math.max(fillHeight, 1.5)}%`,
              }}
            />
          </div>
          <div
            className={`pointer-events-none absolute left-1/2 h-3 w-3 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-white bg-[#111111] shadow-sm transition-transform dark:border-[#18181B] dark:bg-[#F5F5F7] ${
              activeDrag ? 'scale-125' : 'group-hover/fader:scale-110'
            }`}
            style={{ bottom: `${valuePercent}%` }}
          />
        </div>
        <span className="text-[9.5px] font-medium tabular-nums text-[#6E6E73] dark:text-[#98989F]">
          {formatEqFrequency(freqHz)}
        </span>
      </div>
    );
  },
);
VerticalEqFader.displayName = 'VerticalEqFader';

interface TickRulerSliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  formatReadout: (value: number) => string;
  onChange: (next: number) => void;
}

const RULER_TICK_COUNT = 37;

const TickRulerSlider: React.FC<TickRulerSliderProps> = ({
  label,
  value,
  min,
  max,
  step,
  defaultValue,
  formatReadout,
  onChange,
}) => {
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const startXRef = useRef(0);
  const startValRef = useRef(value);

  const {
    displayValue,
    setImmediateTarget,
    nudgeByWheel,
    startDrag,
    updateDrag,
    endDrag,
  } = useSmoothWheelControl({
    value,
    min,
    max,
    step,
    defaultValue,
    commitThrottleMs: 50,
    onCommit: onChange,
  });

  const range = max - min;
  const normalized = range > 0 ? Math.max(0, Math.min(1, (displayValue - min) / range)) : 0.5;
  const centerIndex = Math.floor(RULER_TICK_COUNT / 2);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    startXRef.current = e.clientX;
    startValRef.current = displayValue;
    startDrag();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const width = rulerRef.current?.clientWidth || 300;
    // Dragging right increases value; dragging left decreases value
    const deltaRatio = (e.clientX - startXRef.current) / (width * 0.85);
    updateDrag(startValRef.current + deltaRatio * range);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    endDrag();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    nudgeByWheel(e.deltaX, e.deltaY, e.deltaMode);
  };

  // Continuous GPU-translated tick shift moving right as value increases
  const midVal = (min + max) / 2;
  const offsetSteps = ((displayValue - midVal) / range) * 18;
  const fracShift = offsetSteps - Math.floor(offsetSteps);

  return (
    <div className="flex flex-col gap-2 select-none">
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
          {label}
        </span>
        {Math.abs(displayValue - defaultValue) > 0.001 && (
          <button
            type="button"
            onClick={() => setImmediateTarget(defaultValue)}
            className="text-[11px] font-medium text-[#6E6E73] transition hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
          >
            Reset
          </button>
        )}
      </div>

      {/* Centered downward pointer + tick-mark ruler */}
      <div
        ref={rulerRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={() => setImmediateTarget(defaultValue)}
        onWheel={handleWheel}
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Math.round(displayValue * 100) / 100}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            setImmediateTarget(value + step);
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            setImmediateTarget(value - step);
          }
        }}
        className="relative flex flex-col items-center pt-1 pb-1.5 cursor-ew-resize outline-none"
      >
        {/* Downward center indicator triangle */}
        <div className="mb-1.5 h-0 w-0 border-x-[5px] border-t-[6px] border-x-transparent border-t-[#6E6E73] dark:border-t-[#A1A1AA]" />

        {/* Tick-mark ruler with soft edge fade */}
        <div
          className="relative flex h-7 w-full items-center justify-between overflow-hidden px-1"
          style={{
            WebkitMaskImage:
              'linear-gradient(to right, transparent 0%, #000 14%, #000 86%, transparent 100%)',
            maskImage:
              'linear-gradient(to right, transparent 0%, #000 14%, #000 86%, transparent 100%)',
          }}
        >
          {Array.from({ length: RULER_TICK_COUNT }, (_, idx) => {
            const isCenter = idx === centerIndex;
            const distFromCenter = Math.abs(idx - centerIndex);
            const isMajor = distFromCenter % 4 === 0;
            const tickRatio = idx / (RULER_TICK_COUNT - 1);
            const isFilledSide =
              normalized >= 0.5
                ? tickRatio >= 0.5 && tickRatio <= normalized
                : tickRatio <= 0.5 && tickRatio >= normalized;

            return (
              <span
                key={idx}
                style={{
                  transform: isCenter
                    ? undefined
                    : `translate3d(${(fracShift * 5).toFixed(2)}px, 0, 0)`,
                }}
                className={`rounded-full ${
                  isCenter
                    ? 'h-6 w-[2.5px] bg-[#111111] dark:bg-[#F5F5F7]'
                    : isMajor
                      ? `h-4 w-[2px] ${
                          isFilledSide
                            ? 'bg-[#111111]/75 dark:bg-[#F5F5F7]/80'
                            : 'bg-black/28 dark:bg-white/30'
                        }`
                      : `h-3 w-[1.5px] ${
                          isFilledSide
                            ? 'bg-[#111111]/55 dark:bg-[#F5F5F7]/60'
                            : 'bg-black/18 dark:bg-white/20'
                        }`
                }`}
              />
            );
          })}
        </div>
      </div>

      {/* Bottom row: - button | centered readout pill | + button */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setImmediateTarget(value - step)}
          disabled={value <= min}
          aria-label={`Decrease ${label}`}
          className="flex h-8 w-10 items-center justify-center rounded-xl bg-black/[0.06] text-[#111111] transition hover:bg-black/[0.11] disabled:opacity-35 dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.15]"
        >
          <Minus size={14} strokeWidth={2.2} />
        </button>

        <button
          type="button"
          onDoubleClick={() => setImmediateTarget(defaultValue)}
          title="Double-click to reset"
          className="min-w-[84px] rounded-xl bg-black/[0.06] px-4 py-1.5 text-center text-[13px] font-semibold tabular-nums text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
        >
          {formatReadout(displayValue)}
        </button>

        <button
          type="button"
          onClick={() => setImmediateTarget(value + step)}
          disabled={value >= max}
          aria-label={`Increase ${label}`}
          className="flex h-8 w-10 items-center justify-center rounded-xl bg-black/[0.06] text-[#111111] transition hover:bg-black/[0.11] disabled:opacity-35 dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.15]"
        >
          <Plus size={14} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );
};

interface CompactToggleRowProps {
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}

const CompactToggleRow: React.FC<CompactToggleRowProps> = ({
  label,
  description,
  checked,
  onChange,
}) => (
  <div className="flex items-center justify-between gap-3 py-1">
    <div className="min-w-0">
      <p className="text-[13px] font-semibold leading-tight text-[#111111] dark:text-[#F5F5F7]">
        {label}
      </p>
      <p className="mt-0.5 text-[11.5px] leading-snug text-[#6E6E73] dark:text-[#98989F]">
        {description}
      </p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200 ${
        checked ? 'bg-[#111111] dark:bg-[#F5F5F7]' : 'bg-black/[0.16] dark:bg-white/[0.18]'
      }`}
    >
      <span
        className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full shadow-xs transition-transform duration-200 ${
          checked
            ? 'translate-x-5 bg-white dark:bg-[#111111]'
            : 'translate-x-0 bg-white dark:bg-[#D4D4D8]'
        }`}
      />
    </button>
  </div>
);

export const EqFilterPopover: React.FC = () => {
  const filters = usePlayerStore((s) => s.player.filters);
  const eqPresets = usePlayerStore((s) => s.eqPresets);
  const speedFx = usePlayerStore((s) => s.speedFx);
  const applyEq = usePlayerStore((s) => s.applyEq);
  const saveEqPreset = usePlayerStore((s) => s.saveEqPreset);
  const deleteEqPreset = usePlayerStore((s) => s.deleteEqPreset);
  const toggleFilter = usePlayerStore((s) => s.toggleFilter);
  const setSpeedFx = usePlayerStore((s) => s.setSpeedFx);
  const resetSpeedFx = usePlayerStore((s) => s.resetSpeedFx);

  const [activeTab, setActiveTab] = useState<StudioTab>('eq');
  const morph = useLiquidMorph({ intensity: 'standard' });
  const [localBands, setLocalBands] = useState<EqualizerBand[]>(() =>
    normalizeBands(filters.eqBands),
  );
  const [savingOpen, setSavingOpen] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<EqGroupKey, boolean>>(loadExpandedEqGroups);
  const debounceRef = useRef<number | null>(null);

  const toggleGroup = useCallback((group: EqGroupKey) => {
    setExpandedGroups((prev) => {
      const next = { ...prev, [group]: !prev[group] };
      try {
        window.localStorage.setItem(EQ_GROUPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  const canonicalActivePreset = resolveEqPresetAlias(filters.eqPreset);
  const activePresetMeta = useMemo(
    () => AUDIOPHILE_EQ_PRESETS.find((p) => p.id === canonicalActivePreset) ?? null,
    [canonicalActivePreset],
  );
  const customPresets = useMemo(() => eqPresets.filter((p) => !p.isBuiltin), [eqPresets]);

  useEffect(() => {
    setLocalBands(normalizeBands(filters.eqBands));
  }, [filters.eqBands]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
      }
    };
  }, []);

  const handleBandChange = useCallback(
    (bandIndex: number, gain: number) => {
      setLocalBands((prev) => {
        const next = prev.map((b) => (b.band === bandIndex ? { ...b, gain } : b));
        if (debounceRef.current !== null) {
          window.clearTimeout(debounceRef.current);
        }
        debounceRef.current = window.setTimeout(() => {
          void applyEq({ bands: next });
        }, 70);
        return next;
      });
    },
    [applyEq],
  );

  const handleSelectPreset = (name: string) => {
    const found = eqPresets.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (found) {
      setLocalBands(normalizeBands(found.bands));
    }
    void applyEq({ preset: name });
  };

  const handleResetFlat = () => {
    const flat = createFlatEqBands();
    setLocalBands(flat);
    void applyEq({ preset: 'flat', bands: flat });
  };

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = presetName.trim();
    if (!trimmed) return;
    const ok = await saveEqPreset(trimmed, localBands);
    if (ok) {
      setPresetName('');
      setSavingOpen(false);
    }
  };

  const handleSpeedChange = (nextSpeed: number) => {
    const clamped = clampSpeed(nextSpeed);
    if (speedFx.linkSpeedToPitch) {
      void setSpeedFx({ speed: clamped, pitchSemitones: speedToSemitones(clamped) });
    } else {
      void setSpeedFx({ speed: clamped });
    }
  };

  const handlePitchChange = (nextPitch: number) => {
    const clamped = clampPitchSemitones(nextPitch);
    if (speedFx.linkSpeedToPitch) {
      const linkedSpeed = clampSpeed(semitonesToSpeed(clamped));
      void setSpeedFx({ pitchSemitones: clamped, speed: linkedSpeed });
    } else {
      void setSpeedFx({ pitchSemitones: clamped });
    }
  };

  const handleLinkToggle = (linked: boolean) => {
    if (linked) {
      void setSpeedFx({
        linkSpeedToPitch: true,
        pitchSemitones: speedToSemitones(speedFx.speed),
      });
    } else {
      void setSpeedFx({ linkSpeedToPitch: false });
    }
  };

  const hasCustomSpeedFx =
    Math.abs(speedFx.speed - 1.0) > 0.005 ||
    Math.abs(speedFx.pitchSemitones) > 0.05 ||
    speedFx.reverbEnabled;

  return (
    <motion.div
      layout
      initial={morph.initial}
      animate={morph.animate}
      exit={morph.exit}
      transition={morph.spring}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className={`rz-panel rz-popover absolute bottom-[calc(100%+12px)] right-0 z-50 origin-bottom-right overflow-hidden rounded-[22px] p-4 text-[#111111] dark:text-[#F5F5F7] ${
        activeTab === 'eq' ? 'w-[520px]' : 'w-[376px]'
      }`}
    >
      {/* Top Segmented Tabs: EQ | Speed & FX */}
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-black/[0.06] dark:border-white/[0.08]">
        <div
          role="tablist"
          aria-label="Audio Studio Tabs"
          className="flex items-center gap-1 rounded-full bg-black/[0.05] p-0.5 dark:bg-white/[0.08]"
        >
          {(
            [
              { id: 'eq', label: 'EQ' },
              { id: 'speed', label: 'Speed & FX' },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`relative rounded-full px-3.5 py-1 text-[12px] font-semibold transition-colors ${
                  active
                    ? 'text-white dark:text-[#111111]'
                    : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white'
                }`}
              >
                {active && (
                  <LiquidMorphPill
                    layoutId="eq-studio-tab-pill"
                    intensity="standard"
                    className="rounded-full bg-[#111111] shadow-2xs dark:bg-[#F5F5F7]"
                  />
                )}
                <span className="relative z-10">
                  {tab.label}
                  {tab.id === 'speed' && hasCustomSpeedFx && !active && (
                    <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-cyan-500 align-middle" />
                  )}
                </span>
              </button>
            );
          })}
        </div>

        {activeTab === 'eq' ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSavingOpen((v) => !v)}
              className="flex items-center gap-1 rounded-full bg-black/[0.05] px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13]"
            >
              <Plus size={12} />
              Save Preset
            </button>
            <button
              type="button"
              onClick={handleResetFlat}
              title="Reset EQ to Flat"
              className="flex items-center gap-1 rounded-full bg-black/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-[#6E6E73] transition hover:bg-black/[0.09] hover:text-[#111111] dark:bg-white/[0.08] dark:text-[#98989F] dark:hover:text-white"
            >
              <RotateCcw size={12} />
              Flat
            </button>
          </div>
        ) : (
          hasCustomSpeedFx && (
            <button
              type="button"
              onClick={() => void resetSpeedFx()}
              className="flex items-center gap-1 rounded-full bg-black/[0.05] px-2.5 py-1 text-[11.5px] font-medium text-[#6E6E73] transition hover:bg-black/[0.09] hover:text-[#111111] dark:bg-white/[0.08] dark:text-[#98989F] dark:hover:text-white"
            >
              <RotateCcw size={12} />
              Reset
            </button>
          )
        )}
      </div>

      <LiquidMorphView morphKey={activeTab} intensity="standard">
      {activeTab === 'eq' ? (
        <>
          {savingOpen && (
            <form
              onSubmit={(e) => void handleSavePreset(e)}
              className="mt-3 flex items-center gap-2 rounded-xl bg-black/[0.035] p-2 dark:bg-white/[0.06]"
            >
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="Custom preset name…"
                maxLength={40}
                autoFocus
                className="min-w-0 flex-1 bg-transparent px-2 text-[12.5px] outline-none placeholder:text-[#6E6E73] dark:placeholder:text-[#98989F]"
              />
              <button
                type="submit"
                disabled={!presetName.trim()}
                className="rounded-lg bg-[#111111] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-40 dark:bg-[#F5F5F7] dark:text-[#111111]"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => setSavingOpen(false)}
                className="rounded-lg p-1 text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-white"
              >
                <X size={14} />
              </button>
            </form>
          )}

          {/* Collapsible Audiophile EQ Preset Groups */}
          <div className="rz-scroll mt-3 flex max-h-[168px] flex-col gap-1.5 overflow-y-auto pr-1">
            {EQ_PRESET_CATEGORIES.map((cat) => {
              const items = AUDIOPHILE_EQ_PRESETS.filter((p) => p.category === cat.id);
              const isOpen = expandedGroups[cat.id];
              const hasActiveInside = items.some((p) => p.id === canonicalActivePreset);
              return (
                <div
                  key={cat.id}
                  className="rounded-xl bg-black/[0.025] px-2.5 py-1.5 dark:bg-white/[0.035]"
                >
                  <button
                    type="button"
                    onClick={() => toggleGroup(cat.id)}
                    aria-expanded={isOpen}
                    className="flex w-full items-center justify-between gap-2 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                        {cat.label}
                      </span>
                      {hasActiveInside && !isOpen && (
                        <span className="h-1.5 w-1.5 rounded-full bg-[#111111] dark:bg-[#F5F5F7]" />
                      )}
                    </div>
                    <ChevronDown
                      size={13}
                      className={`text-[#6E6E73] transition-transform duration-200 dark:text-[#98989F] ${
                        isOpen ? 'rotate-180' : ''
                      }`}
                    />
                  </button>
                  <LiquidCollapse open={isOpen} intensity="subtle">
                    <div className="mt-2 flex flex-wrap gap-1.5 pb-0.5">
                      {items.map((preset) => {
                        const isActive = canonicalActivePreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            title={`${preset.description} — ${preset.rationale}`}
                            onClick={() => handleSelectPreset(preset.id)}
                            className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                              isActive
                                ? 'bg-[#111111] text-white shadow-2xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                                : 'bg-black/[0.045] text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.13]'
                            }`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                  </LiquidCollapse>
                </div>
              );
            })}

            {customPresets.length > 0 && (
              <div className="rounded-xl bg-black/[0.025] px-2.5 py-1.5 dark:bg-white/[0.035]">
                <button
                  type="button"
                  onClick={() => toggleGroup('custom')}
                  aria-expanded={expandedGroups.custom}
                  className="flex w-full items-center justify-between gap-2 text-left"
                >
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                    Custom ({customPresets.length})
                  </span>
                  <ChevronDown
                    size={13}
                    className={`text-[#6E6E73] transition-transform duration-200 dark:text-[#98989F] ${
                      expandedGroups.custom ? 'rotate-180' : ''
                    }`}
                  />
                </button>
                <LiquidCollapse open={expandedGroups.custom} intensity="subtle">
                  <div className="mt-2 flex flex-wrap gap-1.5 pb-0.5">
                    {customPresets.map((preset) => {
                      const isActive =
                        filters.eqPreset.toLowerCase() === preset.name.toLowerCase();
                      return (
                        <div
                          key={preset.name}
                          className={`group flex items-center rounded-full text-[11.5px] font-medium transition ${
                            isActive
                              ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
                              : 'bg-black/[0.045] text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.13]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectPreset(preset.name)}
                            className="px-2.5 py-1"
                          >
                            {preset.name}
                          </button>
                          <button
                            type="button"
                            onClick={() => void deleteEqPreset(preset.name)}
                            title={`Delete ${preset.name}`}
                            className="mr-1 rounded-full p-0.5 opacity-60 hover:opacity-100"
                          >
                            <X size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </LiquidCollapse>
              </div>
            )}
          </div>

          {activePresetMeta && (
            <p className="mt-2 px-1 text-[11px] leading-snug text-[#6E6E73] dark:text-[#98989F]">
              <span className="font-semibold text-[#111111] dark:text-[#F5F5F7]">
                {activePresetMeta.label}:
              </span>{' '}
              {activePresetMeta.description}
            </p>
          )}

          {/* 15-Band Vertical Sliders */}
          <div className="mt-3.5 rounded-2xl bg-black/[0.025] px-2.5 py-3 dark:bg-white/[0.04]">
            <div className="grid grid-cols-15 gap-0.5">
              {EQ_BAND_FREQUENCIES.map((freq, idx) => (
                <VerticalEqFader
                  key={freq}
                  band={idx}
                  freqHz={freq}
                  gain={localBands[idx]?.gain ?? 0}
                  onChange={handleBandChange}
                />
              ))}
            </div>
          </div>

          {/* DSP Filter Presets */}
          <div className="mt-3.5 pt-3 border-t border-black/[0.06] dark:border-white/[0.08]">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73] dark:text-[#98989F]">
                DSP Presets
              </span>
              {filters.activePresets.length > 0 && (
                <button
                  type="button"
                  onClick={() => void toggleFilter('reset')}
                  className="text-[11px] font-medium text-rose-600 hover:underline dark:text-rose-400"
                >
                  Reset Effects
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {AUDIO_FILTER_PRESETS.map((preset) => {
                const active = filters.activePresets.includes(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => void toggleFilter(preset)}
                    className={`rounded-full px-3 py-1 text-[12px] font-medium transition ${
                      active
                        ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                        : 'bg-black/[0.045] text-[#111111] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.13]'
                    }`}
                  >
                    {FILTER_LABELS[preset]}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <div className="mt-3.5 flex flex-col gap-4">
          {/* Quick Speed Preset Pills */}
          <div className="grid grid-cols-6 gap-1.5">
            {SPEED_PRESETS.map((preset) => {
              const active = Math.abs(speedFx.speed - preset) < 0.005;
              const label = Number.isInteger(preset * 10)
                ? `x${preset.toFixed(1)}`
                : `x${preset.toFixed(2)}`;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSpeedChange(preset)}
                  className={`rounded-xl py-1.5 text-[12px] font-semibold tabular-nums transition ${
                    active
                      ? 'bg-[#111111] text-white shadow-xs dark:bg-[#F5F5F7] dark:text-[#111111]'
                      : 'bg-black/[0.055] text-[#111111] hover:bg-black/[0.1] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* Speed Tick Ruler */}
          <TickRulerSlider
            label="Speed"
            value={speedFx.speed}
            min={SPEED_MIN}
            max={SPEED_MAX}
            step={0.05}
            defaultValue={1.0}
            formatReadout={(v) => `x${v.toFixed(2)}`}
            onChange={handleSpeedChange}
          />

          {/* Pitch Tick Ruler */}
          <TickRulerSlider
            label="Pitch"
            value={speedFx.pitchSemitones}
            min={PITCH_SEMITONES_MIN}
            max={PITCH_SEMITONES_MAX}
            step={0.5}
            defaultValue={0}
            formatReadout={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} st`}
            onChange={handlePitchChange}
          />

          {/* Toggles */}
          <div className="flex flex-col gap-2.5 pt-2.5 border-t border-black/[0.06] dark:border-white/[0.08]">
            <CompactToggleRow
              label="Link speed to pitch"
              description="Vinyl & tape style: speed alters pitch"
              checked={speedFx.linkSpeedToPitch}
              onChange={handleLinkToggle}
            />
            <CompactToggleRow
              label="Keep across tracks"
              description="Keeps settings active for upcoming tracks"
              checked={speedFx.keepAcrossTracks}
              onChange={(keepAcrossTracks) => void setSpeedFx({ keepAcrossTracks })}
            />
            <CompactToggleRow
              label="Reverb"
              description="Atmospheric space & ambient depth"
              checked={speedFx.reverbEnabled}
              onChange={(reverbEnabled) => void setSpeedFx({ reverbEnabled })}
            />
          </div>
        </div>
      )}
      </LiquidMorphView>
    </motion.div>
  );
};

import React, { useMemo } from 'react';
import type { TexturePreset } from '@kaijin-re-zero/shared';
import { getPrebakedTextureTile } from '@/lib/textureTiles';
import { isDarkTheme, useUiStore } from '@/store/useUiStore';

/**
 * Static pre-baked PNG tile texture overlays (zero live SVG `<feTurbulence>` filters,
 * zero network requests, zero per-frame JS loops).
 */
function buildTextureStyle(
  preset: TexturePreset,
  intensityPercent: number,
  dark: boolean,
): React.CSSProperties | null {
  if (preset === 'none' || intensityPercent <= 0) return null;
  const alpha = Math.max(0.02, Math.min(1, intensityPercent / 100));

  switch (preset) {
    case 'film-grain': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.42,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'paper': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.45,
        mixBlendMode: dark ? 'soft-light' : 'multiply',
      };
    }

    case 'brushed-metal': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const hi = dark ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.42)';
      const lo = dark ? 'rgba(0,0,0,0.18)' : 'rgba(15,23,42,0.06)';
      return {
        backgroundImage: `url("${tile.dataUrl}"), linear-gradient(125deg, ${hi}, transparent 45%, ${lo})`,
        backgroundRepeat: 'repeat, no-repeat',
        backgroundSize: `${tile.size}px ${tile.size}px, 100% 100%`,
        opacity: alpha * 0.55,
        mixBlendMode: dark ? 'overlay' : 'multiply',
      };
    }

    case 'frosted-glass': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const sheen = dark
        ? 'linear-gradient(135deg, rgba(255,255,255,0.12), transparent 55%, rgba(255,255,255,0.06))'
        : 'linear-gradient(135deg, rgba(255,255,255,0.6), transparent 55%, rgba(255,255,255,0.3))';
      return {
        backgroundImage: `${sheen}, url("${tile.dataUrl}")`,
        backgroundRepeat: 'no-repeat, repeat',
        backgroundSize: `100% 100%, ${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.5,
        mixBlendMode: dark ? 'screen' : 'soft-light',
      };
    }

    case 'noise-gradient': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      const c1 = dark ? 'rgba(129, 140, 248, 0.28)' : 'rgba(99, 102, 241, 0.16)';
      const c2 = dark ? 'rgba(244, 114, 182, 0.22)' : 'rgba(236, 72, 153, 0.12)';
      return {
        backgroundImage: `radial-gradient(circle at 18% 22%, ${c1}, transparent 55%), radial-gradient(circle at 82% 78%, ${c2}, transparent 58%), url("${tile.dataUrl}")`,
        backgroundRepeat: 'no-repeat, no-repeat, repeat',
        backgroundSize: `100% 100%, 100% 100%, ${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.6,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'fabric': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.65,
        mixBlendMode: dark ? 'screen' : 'multiply',
      };
    }

    case 'topographic': {
      const tile = getPrebakedTextureTile(preset, dark);
      if (!tile) return null;
      return {
        backgroundImage: `url("${tile.dataUrl}")`,
        backgroundRepeat: 'repeat',
        backgroundSize: `${tile.size}px ${tile.size}px`,
        opacity: alpha * 0.52,
      };
    }

    default:
      return null;
  }
}

export const ThemeBackdropLayer: React.FC = () => {
  const theme = useUiStore((s) => s.theme);
  const texturePreset = useUiStore((s) => s.texturePreset);
  const textureIntensity = useUiStore((s) => s.textureIntensity);
  const customBackground = useUiStore((s) => s.customBackground);
  const customBackgroundDataUrl = useUiStore((s) => s.customBackgroundDataUrl);
  const customBackgroundBakedUrl = useUiStore((s) => s.customBackgroundBakedUrl);
  const customBackgroundPreviewing = useUiStore((s) => s.customBackgroundPreviewing);
  const performanceMode = useUiStore((s) => s.performanceMode);

  const dark = isDarkTheme(theme);

  const textureStyle = useMemo(
    () => buildTextureStyle(texturePreset, textureIntensity, dark),
    [texturePreset, textureIntensity, dark],
  );

  const useBaked = Boolean(
    customBackground.enabled && customBackgroundBakedUrl && !customBackgroundPreviewing,
  );
  const hasRawPreview = Boolean(customBackground.enabled && customBackgroundDataUrl);

  if (!useBaked && !hasRawPreview && !textureStyle) {
    return null;
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
    >
      {/* Pre-baked custom background: ZERO live CSS blur filter and ZERO separate scrim layer at rest */}
      {useBaked && customBackgroundBakedUrl ? (
        <div
          className="absolute inset-0 bg-cover bg-no-repeat"
          style={{
            backgroundImage: `url("${customBackgroundBakedUrl}")`,
            backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
            transform:
              customBackground.zoom !== 100
                ? `scale(${(customBackground.zoom / 100).toFixed(2)})`
                : undefined,
          }}
        />
      ) : (
        hasRawPreview &&
        customBackgroundDataUrl && (
          <>
            <div
              className="absolute inset-0 bg-cover bg-no-repeat"
              style={{
                backgroundImage: `url("${customBackgroundDataUrl}")`,
                backgroundPosition: `${customBackground.positionX}% ${customBackground.positionY}%`,
                transform: `scale(${(customBackground.zoom / 100).toFixed(2)})`,
                filter:
                  !performanceMode && customBackground.blurPx > 0
                    ? `blur(${customBackground.blurPx}px)`
                    : undefined,
              }}
            />
            <div
              className="absolute inset-0"
              style={{
                backgroundColor: dark ? '#08080b' : '#f4f4f8',
                opacity: Math.max(0, Math.min(0.85, customBackground.dimPercent / 100)),
              }}
            />
          </>
        )
      )}

      {/* Pre-baked static PNG tile surface texture layer */}
      {textureStyle && <div className="absolute inset-0" style={textureStyle} />}
    </div>
  );
};

import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './tauriBridge';

export interface BakeBackgroundOptions {
  blurPx: number;
  dimPercent: number;
  dark: boolean;
  maxWidth?: number;
}

export interface BakedBackgroundResult {
  dataUrl: string;
  mimeType: 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode background image'));
    img.src = dataUrl;
  });
}

/**
 * Pre-renders a custom background image with Gaussian blur and contrast-preserving
 * dim scrim baked into a single static WebP (or JPEG fallback) bitmap capped at `<= 1920px`.
 * Eliminates full-screen live CSS `filter: blur(...)` repaints on every frame.
 */
export async function bakeCustomBackground(
  rawDataUrl: string,
  options: BakeBackgroundOptions,
): Promise<BakedBackgroundResult | null> {
  if (!rawDataUrl) return null;

  // In Tauri v2, delegate Gaussian blur + dim scrim baking straight to native Rust (`image_baker`)
  // serving WebP over `http://spotibai.localhost/background/...` — zero offscreen <canvas> VRAM!
  if (isTauriRuntime() && rawDataUrl.includes('/background/')) {
    try {
      const fileName = rawDataUrl.split('?')[0]!.split('/').pop() ?? '';
      if (fileName) {
        const bakedUrl = await invoke<string | null>('backgrounds_bake_native', {
          baseFileName: fileName,
          blurPx: Math.max(0, Math.min(32, Math.round(options.blurPx))),
          dimPercent: Math.max(0, Math.min(85, options.dimPercent)),
          dark: options.dark,
        });
        if (bakedUrl) {
          return {
            dataUrl: bakedUrl,
            mimeType: 'image/webp',
            width: Math.min(1920, options.maxWidth ?? 1920),
            height: 1080,
          };
        }
      }
    } catch {
      // Fall through to canvas path if native bake fails
    }
  }

  if (typeof document === 'undefined') return null;

  const img = await loadImage(rawDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (srcW <= 0 || srcH <= 0) return null;

  const maxW = Math.max(320, Math.min(1920, options.maxWidth ?? 1920));
  const scale = Math.min(1, maxW / srcW, maxW / srcH);
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const blurPx = Math.max(0, Math.min(32, Math.round(options.blurPx)));
  const dimAlpha = Math.max(0, Math.min(0.85, options.dimPercent / 100));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Fill with polarity base first so blur edges never turn transparent
  ctx.fillStyle = options.dark ? '#08080b' : '#f4f4f8';
  ctx.fillRect(0, 0, width, height);

  if (blurPx > 0) {
    // Extend draw bounds past canvas edges so Gaussian blur never feathers the borders dark/clear
    const scaledBlur = Math.max(1, Math.round(blurPx * scale));
    const pad = Math.ceil(scaledBlur * 2.2);
    try {
      ctx.filter = `blur(${scaledBlur}px)`;
    } catch {
      ctx.filter = 'none';
    }
    ctx.drawImage(img, -pad, -pad, width + pad * 2, height + pad * 2);
    ctx.filter = 'none';
  } else {
    ctx.drawImage(img, 0, 0, width, height);
  }

  if (dimAlpha > 0) {
    ctx.fillStyle = options.dark
      ? `rgba(8, 8, 11, ${dimAlpha.toFixed(3)})`
      : `rgba(244, 244, 248, ${dimAlpha.toFixed(3)})`;
    ctx.fillRect(0, 0, width, height);
  }

  let dataUrl = canvas.toDataURL('image/webp', 0.88);
  let mimeType: 'image/webp' | 'image/jpeg' = 'image/webp';
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    mimeType = 'image/jpeg';
  }

  // Explicitly release canvas backing store VRAM
  canvas.width = 0;
  canvas.height = 0;

  return { dataUrl, mimeType, width, height };
}

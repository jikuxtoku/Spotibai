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
  if (typeof document === 'undefined' || !rawDataUrl) return null;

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

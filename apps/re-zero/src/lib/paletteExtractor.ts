import { invoke } from '@tauri-apps/api/core';
import type { ExtractedPalette } from '@kaijin-re-zero/shared';
import { isTauriRuntime } from './tauriBridge';

export type RgbTuple = [number, number, number];

export type ValidImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/**
 * Validates actual file content via magic bytes (never trusting file extensions).
 */
export function validateImageMagicBytes(bytes: Uint8Array): ValidImageMime | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: 47 49 46 38 ("GIF8")
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0)));
}

export function rgbToHex([r, g, b]: RgbTuple): string {
  return (
    '#' +
    [r, g, b]
      .map((c) => clampByte(c).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function hexToRgb(hex: string): RgbTuple | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function rgbToHsl([r, g, b]: RgbTuple): [number, number, number] {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;

  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [(h / 6) * 360, s, l];
}

export function hslToRgb([h, s, l]: [number, number, number]): RgbTuple {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = Math.max(0, Math.min(1, s));
  const ln = Math.max(0, Math.min(1, l));
  if (sn === 0) {
    const v = clampByte(ln * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  return [
    clampByte(hue2rgb(p, q, hn + 1 / 3) * 255),
    clampByte(hue2rgb(p, q, hn) * 255),
    clampByte(hue2rgb(p, q, hn - 1 / 3) * 255),
  ];
}

/**
 * WCAG 2.1 relative luminance in [0, 1].
 */
export function relativeLuminance([r, g, b]: RgbTuple): number {
  const toLin = (c: number) => {
    const s = clampByte(c) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

/**
 * WCAG 2.1 contrast ratio in [1, 21].
 */
export function computeContrastRatio(a: RgbTuple, b: RgbTuple): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

/**
 * Automatically shifts `fg` lightness away from `bg` in HSL space until
 * WCAG AA (`>= minRatio`, default 4.5:1) is satisfied.
 */
export function enforceWcagContrast(
  fg: RgbTuple,
  bg: RgbTuple,
  minRatio = 4.5,
): { rgb: RgbTuple; ratio: number } {
  const initialRatio = computeContrastRatio(fg, bg);
  if (initialRatio >= minRatio) {
    return { rgb: fg, ratio: initialRatio };
  }

  const whiteRatio = computeContrastRatio([255, 255, 255], bg);
  const blackRatio = computeContrastRatio([0, 0, 0], bg);
  const goLighter = whiteRatio >= blackRatio;
  const [h, s, startL] = rgbToHsl(fg);

  let bestRgb = fg;
  let bestRatio = initialRatio;

  for (let step = 1; step <= 24; step++) {
    const t = step / 24;
    const nextL = goLighter ? startL + (1.0 - startL) * t : startL * (1 - t);
    const candidate = hslToRgb([h, s * (1 - t * 0.5), nextL]);
    const ratio = computeContrastRatio(candidate, bg);
    if (ratio > bestRatio) {
      bestRgb = candidate;
      bestRatio = ratio;
    }
    if (ratio >= minRatio) {
      return { rgb: candidate, ratio };
    }
  }

  // Final deterministic high-contrast fallback (every sRGB color has >= 4.58:1 against #fff or #000)
  const fallback: RgbTuple = goLighter ? [255, 255, 255] : [0, 0, 0];
  const fallbackRatio = computeContrastRatio(fallback, bg);
  return fallbackRatio >= bestRatio
    ? { rgb: fallback, ratio: fallbackRatio }
    : { rgb: bestRgb, ratio: bestRatio };
}

export interface RawExtractedPalette {
  dominant: RgbTuple;
  vibrant: RgbTuple;
  averageLuminance: number;
}

/**
 * Deterministic k-means (k = 5) color quantization on an RGBA pixel buffer.
 */
export function extractPaletteFromPixels(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): RawExtractedPalette {
  const totalPixels = Math.max(0, Math.min(Math.floor(rgba.length / 4), width * height));
  if (totalPixels === 0) {
    return {
      dominant: [24, 24, 28],
      vibrant: [56, 189, 248],
      averageLuminance: 0.1,
    };
  }

  // Sample up to ~1024 evenly spaced opaque pixels
  const stride = Math.max(1, Math.floor(totalPixels / 1024));
  const samples: RgbTuple[] = [];
  let lumSum = 0;

  for (let i = 0; i < totalPixels; i += stride) {
    const off = i * 4;
    const a = rgba[off + 3];
    if (a < 128) continue;
    const px: RgbTuple = [rgba[off], rgba[off + 1], rgba[off + 2]];
    samples.push(px);
    lumSum += relativeLuminance(px);
  }

  if (samples.length === 0) {
    return {
      dominant: [24, 24, 28],
      vibrant: [56, 189, 248],
      averageLuminance: 0.1,
    };
  }

  const k = Math.min(5, samples.length);
  const centroids: RgbTuple[] = [];
  for (let c = 0; c < k; c++) {
    const idx = Math.floor((c * samples.length) / k);
    centroids.push([...samples[idx]] as RgbTuple);
  }

  const counts = new Int32Array(k);
  for (let iter = 0; iter < 8; iter++) {
    const sumR = new Float64Array(k);
    const sumG = new Float64Array(k);
    const sumB = new Float64Array(k);
    counts.fill(0);

    for (const [r, g, b] of samples) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        const dr = r - centroids[c][0];
        const dg = g - centroids[c][1];
        const db = b - centroids[c][2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = c;
        }
      }
      sumR[bestIdx] += r;
      sumG[bestIdx] += g;
      sumB[bestIdx] += b;
      counts[bestIdx] += 1;
    }

    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        centroids[c] = [
          Math.round(sumR[c] / counts[c]),
          Math.round(sumG[c] / counts[c]),
          Math.round(sumB[c] / counts[c]),
        ];
      }
    }
  }

  // Pick dominant cluster (highest population) and most vibrant balanced cluster
  let dominantIdx = 0;
  let vibrantIdx = 0;
  let bestVibrantScore = -1;

  for (let c = 0; c < k; c++) {
    if (counts[c] > counts[dominantIdx]) {
      dominantIdx = c;
    }
    const [, sat, light] = rgbToHsl(centroids[c]);
    const lightnessBalance = 1 - Math.abs(light - 0.52) * 1.4;
    const popWeight = Math.sqrt(counts[c] / samples.length);
    const score = sat * Math.max(0.15, lightnessBalance) * (0.4 + 0.6 * popWeight);
    if (score > bestVibrantScore) {
      bestVibrantScore = score;
      vibrantIdx = c;
    }
  }

  return {
    dominant: centroids[dominantIdx],
    vibrant: centroids[vibrantIdx],
    averageLuminance: lumSum / samples.length,
  };
}

/**
 * Generates a cohesive UI theme palette from extracted image colors with
 * mathematically guaranteed WCAG AA (>= 4.5:1) contrast on primary text and accents.
 */
export function buildThemeFromImagePalette(
  extracted: RawExtractedPalette,
  preferDark?: boolean,
): ExtractedPalette {
  const isDark = preferDark !== undefined ? preferDark : extracted.averageLuminance < 0.45;
  const [domH, domS] = rgbToHsl(extracted.dominant);
  const [vibH, vibS] = rgbToHsl(extracted.vibrant);

  // Subtle tinted surface that preserves readability
  const surfaceRgb = hslToRgb([
    domH,
    Math.min(0.24, domS * 0.45),
    isDark ? 0.11 : 0.96,
  ]);

  const rawText: RgbTuple = isDark ? [245, 245, 247] : [17, 17, 20];
  const primaryText = enforceWcagContrast(rawText, surfaceRgb, 7.0);

  const rawMuted: RgbTuple = hslToRgb([domH, Math.min(0.12, domS * 0.3), isDark ? 0.68 : 0.38]);
  const mutedText = enforceWcagContrast(rawMuted, surfaceRgb, 4.5);

  const rawAccent = hslToRgb([
    vibH,
    Math.max(0.45, Math.min(0.85, vibS)),
    isDark ? 0.64 : 0.42,
  ]);
  const safeAccent = enforceWcagContrast(rawAccent, surfaceRgb, 4.5);

  const accentStrongRgb = hslToRgb([
    vibH,
    Math.max(0.55, Math.min(0.92, vibS + 0.08)),
    isDark ? 0.54 : 0.34,
  ]);

  return {
    accent: rgbToHex(safeAccent.rgb),
    accentStrong: rgbToHex(accentStrongRgb),
    surfaceTint: rgbToHex(surfaceRgb),
    textPrimary: rgbToHex(primaryText.rgb),
    textMuted: rgbToHex(mutedText.rgb),
    contrastRatio: primaryText.ratio,
    isDark,
  };
}

/**
 * Browser helper: downscales a data URL onto a 64×64 canvas and runs k-means palette sync
 * in a dedicated Web Worker (with synchronous fallback when `Worker` is unavailable).
 */
let paletteWorkerSeq = 0;
let sharedPaletteWorker: Worker | null = null;

function runPaletteInWorker(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<RawExtractedPalette> | null {
  if (typeof Worker === 'undefined') return null;
  try {
    if (!sharedPaletteWorker) {
      sharedPaletteWorker = new Worker(new URL('./paletteWorker.ts', import.meta.url), {
        type: 'module',
      });
    }
    const worker = sharedPaletteWorker;
    const id = ++paletteWorkerSeq;
    const copy = new Uint8ClampedArray(rgba);
    return new Promise<RawExtractedPalette>((resolve, reject) => {
      const onMessage = (
        ev: MessageEvent<{ id: number; ok: boolean; result?: RawExtractedPalette; error?: string }>,
      ) => {
        if (ev.data?.id !== id) return;
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
        if (ev.data.ok && ev.data.result) {
          resolve(ev.data.result);
        } else {
          reject(new Error(ev.data.error || 'Palette worker error'));
        }
      };
      const onError = (err: ErrorEvent) => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
        reject(err.error ?? new Error(err.message || 'Palette worker crashed'));
      };
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.postMessage({ id, buffer: copy.buffer, width, height }, [copy.buffer]);
    });
  } catch {
    return null;
  }
}

export async function extractPaletteFromDataUrl(
  dataUrl: string,
  preferDark?: boolean,
): Promise<ExtractedPalette> {
  if (isTauriRuntime() && (dataUrl.startsWith('http://') || dataUrl.startsWith('https://'))) {
    try {
      return await invoke<ExtractedPalette>('image_extract_palette', {
        url: dataUrl,
        preferDark,
      });
    } catch {
      // Fall back cleanly if remote URL fails
    }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          reject(new Error('Canvas 2D context unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const imageData = ctx.getImageData(0, 0, size, size);
        canvas.width = 0;
        canvas.height = 0;
        const workerPromise = runPaletteInWorker(imageData.data, size, size);
        if (workerPromise) {
          workerPromise
            .then((raw) => resolve(buildThemeFromImagePalette(raw, preferDark)))
            .catch(() => {
              const fallback = extractPaletteFromPixels(imageData.data, size, size);
              resolve(buildThemeFromImagePalette(fallback, preferDark));
            });
          return;
        }
        const raw = extractPaletteFromPixels(imageData.data, size, size);
        resolve(buildThemeFromImagePalette(raw, preferDark));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Failed to decode background image'));
    img.src = dataUrl;
  });
}

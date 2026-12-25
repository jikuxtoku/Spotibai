import type { TexturePreset } from '@kaijin-re-zero/shared';
import { isTauriRuntime, SPOTIBAI_PROTOCOL_ORIGIN } from './tauriBridge';

const tileCache = new Map<string, { dataUrl: string; size: number }>();

/**
 * Deterministic PRNG so seamless canvas noise tiles look identical across sessions
 * with zero runtime SVG `<feTurbulence>` filter overhead.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

function renderTile(
  preset: Exclude<TexturePreset, 'none'>,
  dark: boolean,
): { dataUrl: string; size: number } | null {
  switch (preset) {
    case 'film-grain': {
      const canvasSize = 256;
      const cssSize = 128;
      const made = makeCanvas(canvasSize);
      if (!made) return null;
      const { canvas, ctx } = made;
      const img = ctx.createImageData(canvasSize, canvasSize);
      const rand = mulberry32(0x1f2e3d4c);
      for (let i = 0; i < img.data.length; i += 4) {
        const g = (rand() + rand() + rand()) / 3;
        const v = Math.floor(32 + g * 180);
        img.data[i] = v;
        img.data[i + 1] = v;
        img.data[i + 2] = v;
        img.data[i + 3] = Math.floor(24 + rand() * 54);
      }
      ctx.putImageData(img, 0, 0);
      return { dataUrl: canvas.toDataURL('image/png'), size: cssSize };
    }

    case 'paper': {
      const size = 192;
      const made = makeCanvas(size);
      if (!made) return null;
      const { canvas, ctx } = made;
      const img = ctx.createImageData(size, size);
      const rand = mulberry32(0x7a6b5c4d);
      // Soft horizontal fiber noise
      for (let y = 0; y < size; y += 1) {
        const rowBias = (Math.sin((y / size) * Math.PI * 16) + rand() * 0.8) * 18;
        for (let x = 0; x < size; x += 1) {
          const idx = (y * size + x) * 4;
          const v = Math.max(0, Math.min(255, Math.floor(140 + rowBias + (rand() - 0.5) * 46)));
          img.data[idx] = v;
          img.data[idx + 1] = Math.max(0, v - (dark ? 2 : 6));
          img.data[idx + 2] = Math.max(0, v - (dark ? 4 : 14));
          img.data[idx + 3] = Math.floor(92 + rand() * 44);
        }
      }
      ctx.putImageData(img, 0, 0);
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.16)' : 'rgba(60,48,36,0.16)';
      ctx.lineWidth = 0.7;
      for (const y of [32, 96, 160]) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.quadraticCurveTo(size * 0.5, y - 4, size, y);
        ctx.stroke();
      }
      return { dataUrl: canvas.toDataURL('image/png'), size };
    }

    case 'brushed-metal': {
      const size = 128;
      const made = makeCanvas(size);
      if (!made) return null;
      const { canvas, ctx } = made;
      const rand = mulberry32(0x31415926);
      for (let x = 0; x < size; x += 1) {
        const bright = rand() > 0.5;
        ctx.fillStyle = bright
          ? dark
            ? `rgba(255,255,255,${(0.05 + rand() * 0.08).toFixed(3)})`
            : `rgba(255,255,255,${(0.28 + rand() * 0.25).toFixed(3)})`
          : dark
            ? `rgba(0,0,0,${(0.08 + rand() * 0.14).toFixed(3)})`
            : `rgba(15,23,42,${(0.03 + rand() * 0.06).toFixed(3)})`;
        ctx.fillRect(x, 0, 1, size);
      }
      return { dataUrl: canvas.toDataURL('image/png'), size };
    }

    case 'frosted-glass': {
      const canvasSize = 256;
      const cssSize = 128;
      const made = makeCanvas(canvasSize);
      if (!made) return null;
      const { canvas, ctx } = made;
      const img = ctx.createImageData(canvasSize, canvasSize);
      const rand = mulberry32(0x27182818);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = Math.floor(110 + rand() * 145);
        img.data[i] = v;
        img.data[i + 1] = v;
        img.data[i + 2] = Math.min(255, v + 6);
        img.data[i + 3] = Math.floor(40 + rand() * 48);
      }
      ctx.putImageData(img, 0, 0);
      return { dataUrl: canvas.toDataURL('image/png'), size: cssSize };
    }

    case 'noise-gradient': {
      const canvasSize = 256;
      const cssSize = 128;
      const made = makeCanvas(canvasSize);
      if (!made) return null;
      const { canvas, ctx } = made;
      const img = ctx.createImageData(canvasSize, canvasSize);
      const rand = mulberry32(0x9e3779b9);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = Math.floor(rand() * 255);
        img.data[i] = v;
        img.data[i + 1] = v;
        img.data[i + 2] = v;
        img.data[i + 3] = Math.floor(36 + rand() * 52);
      }
      ctx.putImageData(img, 0, 0);
      return { dataUrl: canvas.toDataURL('image/png'), size: cssSize };
    }

    case 'fabric': {
      const size = 16;
      const made = makeCanvas(size);
      if (!made) return null;
      const { canvas, ctx } = made;
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.11)' : 'rgba(20,20,28,0.10)';
      ctx.lineWidth = 1;
      for (let d = -size; d <= size * 2; d += 8) {
        ctx.beginPath();
        ctx.moveTo(d, 0);
        ctx.lineTo(d + size, size);
        ctx.stroke();
      }
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.06)' : 'rgba(20,20,28,0.06)';
      for (let d = -size; d <= size * 2; d += 8) {
        ctx.beginPath();
        ctx.moveTo(d, size);
        ctx.lineTo(d + size, 0);
        ctx.stroke();
      }
      return { dataUrl: canvas.toDataURL('image/png'), size };
    }

    case 'topographic': {
      const size = 256;
      const made = makeCanvas(size);
      if (!made) return null;
      const { canvas, ctx } = made;
      ctx.strokeStyle = dark ? 'rgba(255,255,255,0.22)' : 'rgba(17,17,22,0.16)';
      ctx.lineWidth = 1;
      const rows = [42, 92, 144, 196, 240];
      for (let r = 0; r < rows.length; r += 1) {
        const baseY = rows[r]!;
        ctx.beginPath();
        for (let x = 0; x <= size; x += 4) {
          const t = (x / size) * Math.PI * 2;
          const y = baseY + Math.sin(t + r * 1.1) * 14 + Math.cos(t * 2 - r * 0.6) * 6;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.save();
      ctx.translate(128, 128);
      ctx.rotate((-14 * Math.PI) / 180);
      ctx.beginPath();
      ctx.ellipse(0, 0, 56, 31, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(0, 0, 29, 16, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return { dataUrl: canvas.toDataURL('image/png'), size };
    }
  }
}

/**
 * Returns a cached seamless PNG tile data URI for the given texture preset.
 * Pre-baked once per preset/polarity on an offscreen canvas with zero live SVG filters.
 */
const TEXTURE_CSS_SIZES: Record<Exclude<TexturePreset, 'none'>, number> = {
  'film-grain': 128,
  paper: 192,
  'brushed-metal': 128,
  'frosted-glass': 128,
  'noise-gradient': 128,
  fabric: 16,
  topographic: 256,
};

export function getPrebakedTextureTile(
  preset: TexturePreset,
  dark: boolean,
): { dataUrl: string; size: number } | null {
  if (preset === 'none') return null;
  if (isTauriRuntime()) {
    // Zero offscreen <canvas>, zero base64: served directly from native Rust spotibai:// protocol!
    return {
      dataUrl: `${SPOTIBAI_PROTOCOL_ORIGIN}/texture/${preset}?dark=${dark ? '1' : '0'}`,
      size: TEXTURE_CSS_SIZES[preset] ?? 128,
    };
  }
  const key = `${preset}|${dark ? 'd' : 'l'}`;
  const cached = tileCache.get(key);
  if (cached) return cached;
  const rendered = renderTile(preset, dark);
  if (rendered) {
    tileCache.set(key, rendered);
  }
  return rendered;
}

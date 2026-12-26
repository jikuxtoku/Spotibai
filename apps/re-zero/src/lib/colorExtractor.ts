export interface PastelAccentTheme {
  lightWash: string;
  lightEdge: string;
  lightGlow: string;
  darkWash: string;
  darkEdge: string;
  darkGlow: string;
  /** 3-color ambient mesh orbs [primary, secondary, tertiary] for light themes */
  lightOrbs: [string, string, string];
  /** 3-color ambient mesh orbs [primary, secondary, tertiary] for dark themes */
  darkOrbs: [string, string, string];
  hue: number;
}

export function buildPlayerWashBackground(
  pastelTheme: Pick<PastelAccentTheme, 'darkWash' | 'lightWash'>,
  dark: boolean,
): string {
  const baseWash = dark ? pastelTheme.darkWash : pastelTheme.lightWash;
  const accentTint = dark ? 'rgba(34, 211, 238, 0.22)' : 'rgba(6, 182, 212, 0.14)';
  return `linear-gradient(90deg, transparent 30%, ${accentTint} 100%), ${baseWash}`;
}

export const DEFAULT_PASTEL_THEME: PastelAccentTheme = {
  lightWash: 'linear-gradient(90deg, rgba(247, 221, 210, 0.72) 0%, rgba(244, 206, 191, 0.94) 100%)',
  lightEdge: 'rgba(227, 168, 145, 0.95)',
  lightGlow: 'radial-gradient(circle at 28% 35%, rgba(247, 221, 210, 0.72), transparent 68%)',
  darkWash: 'linear-gradient(90deg, rgba(196, 126, 102, 0.24) 0%, rgba(214, 142, 116, 0.38) 100%)',
  darkEdge: 'rgba(229, 164, 140, 0.62)',
  darkGlow: 'radial-gradient(circle at 28% 35%, rgba(206, 132, 108, 0.28), transparent 68%)',
  lightOrbs: [
    'hsla(18, 68%, 82%, 0.58)',
    'hsla(215, 58%, 84%, 0.48)',
    'hsla(332, 52%, 85%, 0.44)',
  ],
  darkOrbs: [
    'hsla(18, 56%, 44%, 0.34)',
    'hsla(222, 54%, 42%, 0.30)',
    'hsla(318, 46%, 40%, 0.26)',
  ],
  hue: 18,
};

const STORAGE_KEY = 're-zero-palette-lru-v2';
const MAX_CACHE_SIZE = 120;
const pastelCache = new Map<string, PastelAccentTheme>();
let hydrated = false;

function hydrateCache(): void {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const entries = JSON.parse(raw) as Array<[string, PastelAccentTheme]>;
    if (!Array.isArray(entries)) return;
    for (const [k, v] of entries.slice(-MAX_CACHE_SIZE)) {
      if (typeof k === 'string' && v && Array.isArray(v.lightOrbs) && Array.isArray(v.darkOrbs)) {
        pastelCache.set(k, v);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

function persistCache(): void {
  if (typeof window === 'undefined') return;
  try {
    const entries = Array.from(pastelCache.entries()).slice(-MAX_CACHE_SIZE);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore quota errors
  }
}

function setCachedTheme(key: string, theme: PastelAccentTheme): void {
  hydrateCache();
  if (pastelCache.has(key)) {
    pastelCache.delete(key);
  } else if (pastelCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = pastelCache.keys().next().value;
    if (oldestKey !== undefined) {
      pastelCache.delete(oldestKey);
    }
  }
  pastelCache.set(key, theme);
  persistCache();
}

function getCachedTheme(key: string): PastelAccentTheme | undefined {
  hydrateCache();
  const found = pastelCache.get(key);
  if (!found) return undefined;
  // Refresh LRU recency
  pastelCache.delete(key);
  pastelCache.set(key, found);
  return found;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (delta !== 0) {
    s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
    switch (max) {
      case rn:
        h = ((gn - bn) / delta + (gn < bn ? 6 : 0)) * 60;
        break;
      case gn:
        h = ((bn - rn) / delta + 2) * 60;
        break;
      default:
        h = ((rn - gn) / delta + 4) * 60;
        break;
    }
  }

  return [Math.round((h + 360) % 360), Math.round(s * 100), Math.round(l * 100)];
}

function buildPastelThemeFromPalette(
  colors: Array<[number, number, number]>,
): PastelAccentTheme {
  const primary = colors[0] ?? [220, 170, 150];
  const [hue1, rawSat1] = rgbToHsl(primary[0], primary[1], primary[2]);

  if (rawSat1 < 8) {
    return {
      lightWash: 'linear-gradient(90deg, rgba(232, 230, 227, 0.72) 0%, rgba(221, 218, 214, 0.94) 100%)',
      lightEdge: 'rgba(180, 176, 170, 0.95)',
      lightGlow: 'radial-gradient(circle at 28% 35%, rgba(225, 222, 218, 0.75), transparent 68%)',
      darkWash: 'linear-gradient(90deg, rgba(160, 160, 168, 0.20) 0%, rgba(185, 185, 194, 0.34) 100%)',
      darkEdge: 'rgba(210, 210, 218, 0.52)',
      darkGlow: 'radial-gradient(circle at 28% 35%, rgba(165, 165, 175, 0.22), transparent 68%)',
      lightOrbs: [
        'hsla(30, 18%, 84%, 0.55)',
        'hsla(220, 16%, 84%, 0.45)',
        'hsla(15, 14%, 86%, 0.40)',
      ],
      darkOrbs: [
        'hsla(240, 12%, 44%, 0.28)',
        'hsla(215, 14%, 38%, 0.24)',
        'hsla(280, 10%, 40%, 0.22)',
      ],
      hue: 28,
    };
  }

  const secondary = colors[1];
  const tertiary = colors[2];

  const [hue2, rawSat2] = secondary
    ? rgbToHsl(secondary[0], secondary[1], secondary[2])
    : [(hue1 + 48) % 360, Math.max(32, rawSat1 - 8)];
  const [hue3, rawSat3] = tertiary
    ? rgbToHsl(tertiary[0], tertiary[1], tertiary[2])
    : [(hue1 + 205) % 360, Math.max(28, rawSat1 - 12)];

  const lightSat1 = Math.min(Math.max(rawSat1, 42), 68);
  const darkSat1 = Math.min(Math.max(rawSat1, 36), 62);
  const lightSat2 = Math.min(Math.max(rawSat2, 36), 64);
  const darkSat2 = Math.min(Math.max(rawSat2, 32), 58);
  const lightSat3 = Math.min(Math.max(rawSat3, 34), 60);
  const darkSat3 = Math.min(Math.max(rawSat3, 30), 54);

  return {
    lightWash: `linear-gradient(90deg, hsla(${hue1}, ${lightSat1}%, 90%, 0.74) 0%, hsla(${hue1}, ${Math.min(lightSat1 + 6, 74)}%, 84%, 0.94) 100%)`,
    lightEdge: `hsla(${hue1}, ${Math.min(lightSat1 + 10, 76)}%, 68%, 0.95)`,
    lightGlow: `radial-gradient(circle at 28% 35%, hsla(${hue1}, ${lightSat1}%, 86%, 0.74), transparent 68%)`,
    darkWash: `linear-gradient(90deg, hsla(${hue1}, ${darkSat1}%, 42%, 0.24) 0%, hsla(${hue1}, ${darkSat1}%, 50%, 0.40) 100%)`,
    darkEdge: `hsla(${hue1}, ${Math.min(darkSat1 + 12, 72)}%, 64%, 0.62)`,
    darkGlow: `radial-gradient(circle at 28% 35%, hsla(${hue1}, ${darkSat1}%, 40%, 0.30), transparent 68%)`,
    lightOrbs: [
      `hsla(${hue1}, ${lightSat1}%, 80%, 0.60)`,
      `hsla(${hue2}, ${lightSat2}%, 82%, 0.50)`,
      `hsla(${hue3}, ${lightSat3}%, 84%, 0.44)`,
    ],
    darkOrbs: [
      `hsla(${hue1}, ${darkSat1}%, 44%, 0.36)`,
      `hsla(${hue2}, ${darkSat2}%, 40%, 0.30)`,
      `hsla(${hue3}, ${darkSat3}%, 38%, 0.26)`,
    ],
    hue: hue1,
  };
}

function loadImageElement(src: string, useAnonymousCors: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (useAnonymousCors) {
      img.crossOrigin = 'anonymous';
    }
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

function sampleTopThreeRgb(img: HTMLImageElement): Array<[number, number, number]> {
  const size = 36;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;

  // 18 hue buckets (20 deg each) weighted by saturation & balanced luminance
  const buckets = Array.from({ length: 18 }, (_, idx) => ({
    idx,
    weight: 0,
    r: 0,
    g: 0,
    b: 0,
  }));

  let fallbackWeight = 0;
  let fallbackR = 0;
  let fallbackG = 0;
  let fallbackB = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (a < 180) continue;

    const [h, s, l] = rgbToHsl(r, g, b);
    fallbackWeight += 1;
    fallbackR += r;
    fallbackG += g;
    fallbackB += b;

    if (l < 14 || l > 90 || s < 14) continue;

    const lumWeight = 1 - Math.abs(l - 52) / 52;
    const satWeight = (s / 100) * 1.4;
    const weight = Math.max(0.05, lumWeight * satWeight);

    const bucketIndex = Math.floor(h / 20) % 18;
    const bucket = buckets[bucketIndex];
    bucket.weight += weight;
    bucket.r += r * weight;
    bucket.g += g * weight;
    bucket.b += b * weight;
  }

  const sorted = [...buckets]
    .filter((b) => b.weight > 0.2)
    .sort((a, b) => b.weight - a.weight);

  const chosen: typeof buckets = [];
  for (const candidate of sorted) {
    if (chosen.length >= 3) break;
    // Prefer distinct hue buckets (at least 2 buckets = 40 deg apart)
    const tooClose = chosen.some((c) => {
      const dist = Math.abs(c.idx - candidate.idx);
      return Math.min(dist, 18 - dist) < 2;
    });
    if (!tooClose) {
      chosen.push(candidate);
    }
  }

  if (chosen.length > 0) {
    return chosen.map((b) => [
      Math.round(b.r / b.weight),
      Math.round(b.g / b.weight),
      Math.round(b.b / b.weight),
    ]);
  }

  if (fallbackWeight > 0) {
    return [
      [
        Math.round(fallbackR / fallbackWeight),
        Math.round(fallbackG / fallbackWeight),
        Math.round(fallbackB / fallbackWeight),
      ],
    ];
  }

  return [];
}

export async function extractPastelTheme(imageUrl: string | null): Promise<PastelAccentTheme> {
  if (!imageUrl) {
    return DEFAULT_PASTEL_THEME;
  }

  const cached = getCachedTheme(imageUrl);
  if (cached) {
    return cached;
  }

  try {
    // Fast zero-base64 native Rust path in Tauri runtime (~300 B JSON vs multi-MB base64 IPC)
    if (window.reZero?.extractPastelTheme) {
      const nativeTheme = await window.reZero.extractPastelTheme(imageUrl);
      if (nativeTheme && Array.isArray(nativeTheme.lightOrbs) && Array.isArray(nativeTheme.darkOrbs)) {
        setCachedTheme(imageUrl, nativeTheme);
        return nativeTheme;
      }
    }

    let img: HTMLImageElement | null = null;

    if (window.reZero?.fetchImageDataUrl && /^https?:\/\//i.test(imageUrl)) {
      const dataUrl = await window.reZero.fetchImageDataUrl(imageUrl);
      if (dataUrl) {
        img = await loadImageElement(dataUrl, false);
      }
    }

    if (!img) {
      img = await loadImageElement(imageUrl, !imageUrl.startsWith('data:'));
    }

    const palette = sampleTopThreeRgb(img);
    if (palette.length === 0) {
      return DEFAULT_PASTEL_THEME;
    }

    const theme = buildPastelThemeFromPalette(palette);
    setCachedTheme(imageUrl, theme);
    return theme;
  } catch {
    return DEFAULT_PASTEL_THEME;
  }
}

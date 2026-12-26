import { resolveArtworkUrl } from './format';

export type ArtworkSizeHint = 'thumb' | 'card' | 'hero';

export interface ArtworkCandidate {
  url: string;
  cropLetterbox: boolean;
}

const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_THUMB_REGEX = /^\/(?:vi|vi_webp)\/([A-Za-z0-9_-]{11})(?:\/|$)/;
const GOOGLE_SIZE_PX: Record<ArtworkSizeHint, number> = {
  thumb: 120,
  card: 280,
  hero: 544,
};

const REMOTE_ART_BUCKET_PX: Record<ArtworkSizeHint, number> = {
  thumb: 160,
  card: 280,
  hero: 544,
};

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function wrapRemoteArtProxy(url: string, sizeHint?: ArtworkSizeHint): string | null {
  if (!isTauriRuntime() || !/^https?:\/\//i.test(url)) return null;
  const sz = REMOTE_ART_BUCKET_PX[sizeHint ?? 'card'];
  return `http://spotibai.localhost/remote-art?url=${encodeURIComponent(url)}&size=${sz}`;
}

function isYoutubeThumbHost(host: string): boolean {
  return (
    host === 'i.ytimg.com' ||
    host === 'img.youtube.com' ||
    /^i\d+\.ytimg\.com$/.test(host)
  );
}

function isGoogleArtworkHost(host: string): boolean {
  return host === 'lh3.googleusercontent.com' || host === 'yt3.ggpht.com';
}

function rewriteGoogleArtworkSize(url: string, sizeHint?: ArtworkSizeHint): string {
  if (!sizeHint) return url;
  const px = GOOGLE_SIZE_PX[sizeHint];
  if (/=w\d+-h\d+[^/?#]*$/i.test(url)) {
    return url.replace(/=w\d+-h\d+[^/?#]*$/i, `=w${px}-h${px}-l90-rj`);
  }
  if (/=s\d+[^/?#]*$/i.test(url)) {
    return url.replace(/=s\d+[^/?#]*$/i, `=w${px}-h${px}-l90-rj`);
  }
  return url;
}

function buildYoutubeCascade(videoId: string, sizeHint?: ArtworkSizeHint): ArtworkCandidate[] {
  if (sizeHint === 'thumb') {
    const mq = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    const proxied = wrapRemoteArtProxy(mq, 'thumb');
    const out: ArtworkCandidate[] = [];
    if (proxied) out.push({ url: proxied, cropLetterbox: false });
    out.push({ url: mq, cropLetterbox: false });
    out.push({ url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, cropLetterbox: true });
    return out;
  }
  if (sizeHint === 'card') {
    return [
      { url: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, cropLetterbox: false },
      { url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, cropLetterbox: true },
    ];
  }
  return [
    { url: `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`, cropLetterbox: true },
    { url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, cropLetterbox: true },
  ];
}

function pushUnique(
  list: ArtworkCandidate[],
  seen: Set<string>,
  candidate: ArtworkCandidate,
): void {
  if (!candidate.url || seen.has(candidate.url)) return;
  seen.add(candidate.url);
  list.push(candidate);
}

export function getArtworkCandidates(
  rawUrl: string | null | undefined,
  bridgeUrl: string,
  bridgeToken: string,
  fallbackVideoId?: string | null,
  sizeHint?: ArtworkSizeHint,
): ArtworkCandidate[] {
  const candidates: ArtworkCandidate[] = [];
  const seen = new Set<string>();
  const validFallbackId =
    fallbackVideoId && YOUTUBE_ID_REGEX.test(fallbackVideoId.trim())
      ? fallbackVideoId.trim()
      : null;

  const resolved = resolveArtworkUrl(rawUrl, bridgeUrl, bridgeToken);
  if (!resolved) {
    if (validFallbackId) {
      for (const item of buildYoutubeCascade(validFallbackId, sizeHint)) {
        pushUnique(candidates, seen, item);
      }
    }
    return candidates;
  }

  try {
    const parsed = new URL(resolved);
    const host = parsed.hostname.toLowerCase();

    if (isYoutubeThumbHost(host)) {
      const match = parsed.pathname.match(YOUTUBE_THUMB_REGEX);
      const id = match?.[1] ?? validFallbackId;
      if (id) {
        for (const item of buildYoutubeCascade(id, sizeHint)) {
          pushUnique(candidates, seen, item);
        }
        // Always keep the original track artworkUrl as the final fallback
        // (for instance when signed ?sqp= params or custom filenames are used).
        pushUnique(candidates, seen, { url: resolved, cropLetterbox: true });
        return candidates;
      }
    }

    const sizedUrl = isGoogleArtworkHost(host) ? rewriteGoogleArtworkSize(resolved, sizeHint) : resolved;
    // Route non-Google/non-YouTube remote images (e.g. SoundCloud/Spotify CDN) through the
    // size-capped disk-cached WebP proxy in Tauri runtime so WebView2 never decodes oversized art.
    if (!isGoogleArtworkHost(host) && !host.endsWith('spotibai.localhost')) {
      const proxied = wrapRemoteArtProxy(sizedUrl, sizeHint);
      if (proxied) {
        pushUnique(candidates, seen, { url: proxied, cropLetterbox: false });
      }
    }
    pushUnique(candidates, seen, { url: sizedUrl, cropLetterbox: false });
    if (sizedUrl !== resolved) {
      pushUnique(candidates, seen, { url: resolved, cropLetterbox: false });
    }

    // If a non-ytimg HD source (e.g. lh3.googleusercontent.com) fails/expires,
    // gracefully cascade to YouTube thumbnails when a video ID is known.
    if (validFallbackId && isGoogleArtworkHost(host)) {
      for (const item of buildYoutubeCascade(validFallbackId, sizeHint)) {
        pushUnique(candidates, seen, item);
      }
    }

    return candidates;
  } catch {
    pushUnique(candidates, seen, { url: resolved, cropLetterbox: false });
    if (validFallbackId) {
      for (const item of buildYoutubeCascade(validFallbackId, sizeHint)) {
        pushUnique(candidates, seen, item);
      }
    }
    return candidates;
  }
}

export function isYoutubePlaceholderImage(
  naturalWidth: number,
  naturalHeight: number,
): boolean {
  return naturalWidth <= 120 && naturalHeight <= 90;
}

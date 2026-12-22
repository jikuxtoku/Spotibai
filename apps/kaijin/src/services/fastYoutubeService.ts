import { parseCanonicalTrackId, toCanonicalTrackId, type Track } from '@kaijin-re-zero/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('services:fast-youtube');

export interface ResolvedDirectStream {
  url: string;
  userAgent: string;
  contentType: string;
  contentLength?: number;
  itag?: number;
  codec?: string;
  bitrateKbps?: number;
  sampleRate?: number;
  loudnessDb?: number | null;
  clientName?: string;
  cappedAt1MiB?: boolean;
}

export interface ResolveYoutubeStreamOptions {
  preferFormat?: 'opus' | 'aac';
  forceRefreshVisitorData?: boolean;
  signal?: AbortSignal;
}

interface InnerTubeClientSpec {
  name: string;
  userAgent: string;
  client: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  needsVisitorData?: boolean;
  cappedAt1MiB?: boolean;
}

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

const ANDROID_VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';

const INNERTUBE_CLIENTS: InnerTubeClientSpec[] = [
  {
    // Primary: VISIONOS with visitorData returns unrestricted googlevideo URLs
    // that allow full-file playback & seeking past 1 MiB (HTTP 206 across entire file).
    name: 'VISIONOS',
    userAgent: VISIONOS_UA,
    needsVisitorData: true,
    extraHeaders: {
      'X-Youtube-Client-Name': '101',
      'X-Youtube-Client-Version': '1.02',
    },
    client: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      userAgent: VISIONOS_UA,
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      timeZone: 'UTC',
      utcOffsetMinutes: 0,
    },
  },
  {
    // Secondary: ANDROID_VR fallback (may be capped at 1 MiB without PO token)
    name: 'ANDROID_VR',
    userAgent: ANDROID_VR_UA,
    cappedAt1MiB: true,
    extraHeaders: {
      'X-Youtube-Client-Name': '28',
      'X-Youtube-Client-Version': '1.60.19',
    },
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.60.19',
      osName: 'Android',
      osVersion: '12L',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      hl: 'en',
      gl: 'US',
    },
  },
  {
    // Fallback if VISIONOS and ANDROID_VR fail (note: may be capped at 1 MiB without PO token)
    name: 'ANDROID_SDKLESS',
    userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
    cappedAt1MiB: true,
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      osName: 'Android',
      osVersion: '11',
      hl: 'en',
      gl: 'US',
    },
  },
];

const VISITOR_DATA_TTL_MS = 20 * 60 * 1000;
let cachedVisitorData: { value: string; expiresAt: number } | null = null;
let visitorDataInFlight: Promise<string | null> | null = null;

export async function getYoutubeVisitorData(
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!forceRefresh && cachedVisitorData && cachedVisitorData.expiresAt > Date.now()) {
    return cachedVisitorData.value;
  }
  if (visitorDataInFlight) {
    return visitorDataInFlight;
  }

  visitorDataInFlight = (async () => {
    try {
      const fetchSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
        : AbortSignal.timeout(4000);
      const res = await fetch('https://www.youtube.com/sw.js_data', {
        headers: { 'User-Agent': VISIONOS_UA },
        signal: fetchSignal,
      });
      if (!res.ok) return null;
      const text = await res.text();
      const json = JSON.parse(text.replace(/^\)\]\}'\n?/, '')) as unknown;
      const visitorData = (json as Array<Array<Array<Array<Array<unknown>>>>>)?.[0]?.[2]?.[0]?.[0]?.[13];
      if (typeof visitorData === 'string' && visitorData.length > 0) {
        cachedVisitorData = {
          value: visitorData,
          expiresAt: Date.now() + VISITOR_DATA_TTL_MS,
        };
        return visitorData;
      }
      return null;
    } catch (err) {
      log.debug('Failed to fetch YouTube visitorData:', err);
      return null;
    } finally {
      visitorDataInFlight = null;
    }
  })();

  return visitorDataInFlight;
}

function isElectronCompatibleAudioMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return (
    lower.startsWith('audio/webm') ||
    lower.startsWith('audio/mp4') ||
    lower.includes('opus') ||
    lower.includes('mp4a') ||
    lower.includes('ogg') ||
    lower.includes('vorbis') ||
    lower.includes('mpeg')
  );
}

/**
 * Extracts an 11-character YouTube video ID from a URL, canonical `yt:<id>`, or bare identifier.
 */
export function extractYoutubeVideoId(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  const canonical = parseCanonicalTrackId(trimmed);
  if (canonical.prefix === 'yt' && /^[A-Za-z0-9_-]{11}$/.test(canonical.rawId)) {
    return canonical.rawId;
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const seg = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      return seg && /^[A-Za-z0-9_-]{11}$/.test(seg) ? seg : null;
    }
    if (host.endsWith('youtube.com')) {
      const v = parsed.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const match = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/.exec(parsed.pathname);
      if (match?.[1]) return match[1];
    }
  } catch {
    // Not a valid URL
  }
  return null;
}

interface AdaptiveFormat {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number;
  audioQuality?: string;
  audioSampleRate?: string | number;
  contentLength?: string | number;
}

interface InnerTubePlayerResponse {
  playabilityStatus?: { status?: string };
  streamingData?: { adaptiveFormats?: AdaptiveFormat[] };
  playerConfig?: {
    audioConfig?: {
      loudnessDb?: number;
    };
  };
}

function getFormatRank(
  format: AdaptiveFormat & { mimeType: string },
  preferFormat: 'opus' | 'aac',
): number {
  const mime = format.mimeType.toLowerCase();
  const isOpus = mime.includes('opus') || mime.includes('webm') || format.itag === 251 || format.itag === 250 || format.itag === 249;
  const isAac = mime.includes('mp4a') || mime.includes('mp4') || format.itag === 140 || format.itag === 139 || format.itag === 141;

  if (preferFormat === 'aac') {
    if (format.itag === 140) return 500;
    if (isAac) return 400;
    if (format.itag === 251) return 300;
    if (isOpus) return 200;
    return 100;
  }

  // Default: prefer 48 kHz Opus WebM (itag 251) #1, then other Opus WebM, then itag 140 AAC M4A
  if (format.itag === 251) return 500;
  if (isOpus) return 400;
  if (format.itag === 140) return 300;
  if (isAac) return 200;
  return 100;
}

function deriveCodecMetadata(
  format: AdaptiveFormat & { mimeType: string },
  contentType: string,
): { codec: string; sampleRate: number; bitrateKbps?: number } {
  const mime = format.mimeType.toLowerCase();
  const isOpus =
    mime.includes('opus') ||
    mime.includes('webm') ||
    format.itag === 251 ||
    format.itag === 250 ||
    format.itag === 249;
  const isAac =
    mime.includes('mp4a') ||
    mime.includes('mp4') ||
    format.itag === 140 ||
    format.itag === 139 ||
    format.itag === 141;

  const rawSampleRate =
    typeof format.audioSampleRate === 'number'
      ? format.audioSampleRate
      : typeof format.audioSampleRate === 'string'
        ? Number.parseInt(format.audioSampleRate, 10)
        : NaN;
  const sampleRate =
    Number.isFinite(rawSampleRate) && rawSampleRate > 0
      ? rawSampleRate
      : isOpus
        ? 48000
        : 44100;

  const codec = isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : contentType;

  const rawBps =
    typeof format.averageBitrate === 'number' && format.averageBitrate > 0
      ? format.averageBitrate
      : typeof format.bitrate === 'number' && format.bitrate > 0
        ? format.bitrate
        : 0;
  const bitrateKbps = rawBps > 0 ? Math.round(rawBps / 1000) : undefined;

  return {
    codec,
    sampleRate,
    ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
  };
}

/**
 * Resolves a direct playable YouTube audio stream URL in ~115-500ms using
 * pure-Node InnerTube API calls (avoiding cold 3-4s yt-dlp subprocess startup).
 */
export async function resolveYoutubeAudioStreamFast(
  videoId: string,
  options?: ResolveYoutubeStreamOptions,
): Promise<ResolvedDirectStream | null> {
  const preferFormat: 'opus' | 'aac' = options?.preferFormat === 'aac' ? 'aac' : 'opus';

  for (const spec of INNERTUBE_CLIENTS) {
    // For VISIONOS, if it fails with cached visitorData, retry once with a freshly fetched visitorData
    const maxAttempts = spec.needsVisitorData && !options?.forceRefreshVisitorData ? 2 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      try {
        const forceRefreshVd = Boolean(options?.forceRefreshVisitorData) || attempt > 0;
        const visitorData = spec.needsVisitorData
          ? await getYoutubeVisitorData(forceRefreshVd, options?.signal)
          : null;
        if (spec.needsVisitorData && !visitorData) break;

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': spec.userAgent,
          Origin: 'https://www.youtube.com',
          ...spec.extraHeaders,
        };
        if (visitorData) {
          headers['X-Goog-Visitor-Id'] = visitorData;
        }

        const clientPayload = visitorData ? { ...spec.client, visitorData } : spec.client;
        const reqSignal = options?.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(4500)])
          : AbortSignal.timeout(4500);

        const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
            context: { client: clientPayload },
          }),
          signal: reqSignal,
        });

        if (!res.ok) continue;
        const data = (await res.json()) as InnerTubePlayerResponse;

        if (data?.playabilityStatus?.status !== 'OK') continue;
        const formats = (data.streamingData?.adaptiveFormats ?? []).filter(
          (f): f is Required<Pick<AdaptiveFormat, 'url' | 'mimeType'>> & AdaptiveFormat =>
            typeof f.url === 'string' &&
            f.url.length > 0 &&
            typeof f.mimeType === 'string' &&
            f.mimeType.startsWith('audio/') &&
            isElectronCompatibleAudioMime(f.mimeType),
        );

        if (formats.length === 0) break;

        formats.sort((a, b) => {
          const rankDiff = getFormatRank(b, preferFormat) - getFormatRank(a, preferFormat);
          if (rankDiff !== 0) return rankDiff;
          return (b.averageBitrate ?? b.bitrate ?? 0) - (a.averageBitrate ?? a.bitrate ?? 0);
        });

        const best = formats[0];
        const contentType = best.mimeType.split(';')[0]?.trim() || 'audio/webm';
        const parsedLength =
          typeof best.contentLength === 'number'
            ? best.contentLength
            : typeof best.contentLength === 'string'
              ? Number.parseInt(best.contentLength, 10)
              : NaN;
        const contentLength =
          Number.isSafeInteger(parsedLength) && parsedLength > 0 ? parsedLength : undefined;

        const rawLoudness = data?.playerConfig?.audioConfig?.loudnessDb;
        const loudnessDb =
          typeof rawLoudness === 'number' && Number.isFinite(rawLoudness) ? rawLoudness : null;

        const { codec, sampleRate, bitrateKbps } = deriveCodecMetadata(best, contentType);

        return {
          url: best.url,
          userAgent: spec.userAgent,
          contentType,
          ...(contentLength !== undefined ? { contentLength } : {}),
          ...(typeof best.itag === 'number' ? { itag: best.itag } : {}),
          codec,
          ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
          sampleRate,
          loudnessDb,
          clientName: spec.name,
          ...(spec.cappedAt1MiB ? { cappedAt1MiB: true } : {}),
        };
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' || options?.signal?.aborted) {
          throw err;
        }
        log.debug(`InnerTube ${spec.name} (attempt ${attempt + 1}) resolve failed for ${videoId}:`, err);
      }
    }
  }

  return null;
}

function parseYoutubeDurationMs(text: string | undefined): number {
  if (!text) return 0;
  const parts = text
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return 0;
}

function readRunsText(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as { simpleText?: string; runs?: Array<{ text?: string }> };
  if (typeof rec.simpleText === 'string') return rec.simpleText;
  if (Array.isArray(rec.runs)) {
    return rec.runs.map((r) => r.text ?? '').join('');
  }
  return '';
}

/**
 * Fast direct YouTube HTML search fallback (~500-850ms).
 * Caps results to `limit` (default 15) and skips secondary metadata fetches.
 */
export async function fastYoutubeSearch(
  query: string,
  limit = 15,
  source: 'youtube' | 'ytmusic' = 'youtube',
): Promise<Track[]> {
  const effectiveQuery = source === 'ytmusic' ? `${query} official audio` : query;
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(effectiveQuery)}&hl=en&gl=US`;

  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(6000),
  });

  if (!res.ok) {
    throw new Error(`YouTube search returned HTTP ${res.status}`);
  }

  const html = await res.text();
  const match =
    /var ytInitialData = (\{.+?\});<\/script>/.exec(html) ??
    /window\["ytInitialData"\] = (\{.+?\});/.exec(html);

  if (!match?.[1]) {
    return [];
  }

  const json = JSON.parse(match[1]) as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: Array<{
              itemSectionRenderer?: {
                contents?: Array<{
                  videoRenderer?: {
                    videoId?: string;
                    title?: unknown;
                    ownerText?: unknown;
                    longBylineText?: unknown;
                    lengthText?: unknown;
                    thumbnail?: {
                      thumbnails?: Array<{
                        url?: string;
                        width?: number;
                        height?: number;
                      }>;
                    };
                    badges?: Array<{ metadataBadgeRenderer?: { style?: string } }>;
                  };
                }>;
              };
            }>;
          };
        };
      };
    };
  };

  const sections =
    json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents ?? [];

  const tracks: Track[] = [];
  const seen = new Set<string>();

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents ?? [];
    for (const item of items) {
      const vr = item?.videoRenderer;
      if (!vr?.videoId || seen.has(vr.videoId)) continue;
      seen.add(vr.videoId);

      const title = readRunsText(vr.title).trim();
      if (!title) continue;

      const author = (
        readRunsText(vr.ownerText) ||
        readRunsText(vr.longBylineText) ||
        'Unknown Artist'
      ).trim();

      const lengthStr = readRunsText(vr.lengthText).trim();
      const durationMs = parseYoutubeDurationMs(lengthStr);
      const isLiveBadge = Boolean(
        vr.badges?.some((b) =>
          b.metadataBadgeRenderer?.style?.toLowerCase().includes('live'),
        ),
      );
      const isStream = isLiveBadge;

      const thumbnails = vr.thumbnail?.thumbnails ?? [];
      const googleThumbs = thumbnails.filter(
        (t): t is { url: string; width?: number; height?: number } =>
          typeof t?.url === 'string' && t.url.includes('lh3.googleusercontent.com'),
      );
      const squareGoogleThumb = googleThumbs
        .filter((t) => typeof t.width === 'number' && typeof t.height === 'number' && t.width === t.height)
        .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      const bestGoogleThumb =
        squareGoogleThumb ??
        googleThumbs.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      const artworkUrl =
        bestGoogleThumb?.url ?? `https://i.ytimg.com/vi/${vr.videoId}/maxresdefault.jpg`;

      tracks.push({
        encoded: '',
        identifier: toCanonicalTrackId(source, vr.videoId),
        title,
        author,
        durationMs,
        isStream,
        isSeekable: !isStream,
        uri: `https://www.youtube.com/watch?v=${vr.videoId}`,
        artworkUrl,
        source,
        isrc: null,
        localPath: null,
        requester: null,
      });

      if (tracks.length >= limit) {
        return tracks;
      }
    }
  }

  return tracks;
}

interface NextRendererThumb {
  url?: string;
  width?: number;
  height?: number;
}

interface NextVideoCandidate {
  videoId?: string;
  title?: unknown;
  shortBylineText?: unknown;
  longBylineText?: unknown;
  lengthText?: unknown;
  thumbnail?: { thumbnails?: NextRendererThumb[] };
}

function pickBestThumb(videoId: string, thumbs?: NextRendererThumb[]): string {
  const list = thumbs ?? [];
  const googleThumbs = list.filter(
    (t): t is { url: string; width?: number; height?: number } =>
      typeof t?.url === 'string' && t.url.includes('lh3.googleusercontent.com'),
  );
  const square = googleThumbs
    .filter((t) => typeof t.width === 'number' && typeof t.height === 'number' && t.width === t.height)
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  const best = square ?? googleThumbs.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
  return best?.url ?? `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
}

function collectNextVideoCandidates(node: unknown, out: NextVideoCandidate[], depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 14 || out.length >= 40) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectNextVideoCandidates(item, out, depth + 1);
      if (out.length >= 40) break;
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.playlistPanelVideoRenderer && typeof rec.playlistPanelVideoRenderer === 'object') {
    out.push(rec.playlistPanelVideoRenderer as NextVideoCandidate);
  }
  if (rec.compactVideoRenderer && typeof rec.compactVideoRenderer === 'object') {
    out.push(rec.compactVideoRenderer as NextVideoCandidate);
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') {
      collectNextVideoCandidates(val, out, depth + 1);
      if (out.length >= 40) break;
    }
  }
}

/**
 * Fetches related / radio tracks for a YouTube video ID via InnerTube /youtubei/v1/next
 * (YouTube Mix RD<videoId> + watch-next recommendations).
 */
export async function fetchYoutubeRelatedTracks(
  videoId: string,
  limit = 12,
): Promise<Track[]> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return [];

  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Origin: 'https://www.youtube.com',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify({
        videoId,
        playlistId: `RD${videoId}`,
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250219.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
      }),
      signal: AbortSignal.timeout(5500),
    });

    if (!res.ok) return [];
    const data = (await res.json()) as unknown;

    const rawCandidates: NextVideoCandidate[] = [];
    collectNextVideoCandidates(data, rawCandidates);

    const tracks: Track[] = [];
    const seen = new Set<string>([videoId]);

    for (const c of rawCandidates) {
      const id = c.videoId?.trim();
      if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
      seen.add(id);

      const title = readRunsText(c.title).trim();
      if (!title) continue;

      const author = (
        readRunsText(c.shortBylineText) ||
        readRunsText(c.longBylineText) ||
        'Unknown Artist'
      ).trim();

      const lengthStr = readRunsText(c.lengthText).trim();
      const durationMs = parseYoutubeDurationMs(lengthStr);
      // Skip live streams and >15m mixes/compilations
      if (durationMs <= 0 || durationMs > 15 * 60 * 1000) continue;

      tracks.push({
        encoded: '',
        identifier: toCanonicalTrackId('youtube', id),
        title,
        author,
        durationMs,
        isStream: false,
        isSeekable: true,
        uri: `https://www.youtube.com/watch?v=${id}`,
        artworkUrl: pickBestThumb(id, c.thumbnail?.thumbnails),
        source: 'youtube',
        isrc: null,
        localPath: null,
        requester: null,
      });

      if (tracks.length >= limit) break;
    }

    return tracks;
  } catch (err) {
    log.debug(`InnerTube related tracks lookup failed for ${videoId}:`, err);
    return [];
  }
}

/**
 * Parses YouTube view count labels like "123,456,789 views", "4.2M views", "850K views", "1.1B views".
 */
export function parseYoutubeViewCount(text: string | null | undefined): number | null {
  if (!text) return null;
  const cleaned = text.replace(/views?/i, '').trim();
  if (!cleaned) return null;

  const compactMatch = /^([\d.,]+)\s*([KMB])$/i.exec(cleaned);
  if (compactMatch) {
    const num = Number(compactMatch[1].replace(/,/g, ''));
    if (!Number.isFinite(num)) return null;
    const suffix = compactMatch[2].toUpperCase();
    const mult = suffix === 'B' ? 1_000_000_000 : suffix === 'M' ? 1_000_000 : 1_000;
    return Math.round(num * mult);
  }

  const digits = cleaned.replace(/[^\d]/g, '');
  if (!digits) return null;
  const parsed = Number(digits);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Parses relative YouTube publish labels like "3 years ago", "5 months ago", "2 weeks ago",
 * "Streamed 1 day ago" into an approximate age in days for sorting by release recency.
 */
export function parsePublishedDaysAgo(text: string | null | undefined): number | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  const match = /(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/.exec(lower);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = match[2];
  switch (unit) {
    case 'second':
    case 'minute':
    case 'hour':
      return 0;
    case 'day':
      return amount;
    case 'week':
      return amount * 7;
    case 'month':
      return amount * 30;
    case 'year':
      return amount * 365;
    default:
      return null;
  }
}

export interface YoutubeArtistRawTrack {
  track: Track;
  viewCount: number | null;
  publishedLabel: string | null;
  publishedDaysAgo: number | null;
}

export interface YoutubeArtistRawRelease {
  id: string;
  title: string;
  subtitle: string | null;
  artworkUrl: string | null;
  url: string | null;
  trackCount: number | null;
}

export interface YoutubeArtistData {
  imageUrl: string | null;
  subscriberText: string | null;
  tracks: YoutubeArtistRawTrack[];
  releases: YoutubeArtistRawRelease[];
}

/**
 * Queries YouTube InnerTube search for an artist to gather channel avatar/subscribers,
 * tracks with real view counts and relative publish dates, and any album/playlist releases.
 */
export async function fetchYoutubeArtistData(
  artistName: string,
  limit = 25,
): Promise<YoutubeArtistData> {
  const empty: YoutubeArtistData = {
    imageUrl: null,
    subscriberText: null,
    tracks: [],
    releases: [],
  };
  const trimmed = artistName.trim();
  if (!trimmed) return empty;

  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Origin: 'https://www.youtube.com',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify({
        query: `${trimmed} official audio`,
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250219.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
      }),
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) return empty;
    const data = (await res.json()) as {
      contents?: {
        twoColumnSearchResultsRenderer?: {
          primaryContents?: {
            sectionListRenderer?: {
              contents?: Array<{
                itemSectionRenderer?: {
                  contents?: Array<Record<string, unknown>>;
                };
              }>;
            };
          };
        };
      };
    };

    const sections =
      data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
        ?.contents ?? [];

    let imageUrl: string | null = null;
    let subscriberText: string | null = null;
    const tracks: YoutubeArtistRawTrack[] = [];
    const releases: YoutubeArtistRawRelease[] = [];
    const seenVideoIds = new Set<string>();
    const seenReleaseIds = new Set<string>();

    for (const section of sections) {
      const items = section.itemSectionRenderer?.contents ?? [];
      for (const item of items) {
        // Channel metadata (avatar & subscriber count)
        const cr = item.channelRenderer as
          | {
              thumbnail?: { thumbnails?: Array<{ url?: string; width?: number }> };
              subscriberCountText?: unknown;
              videoCountText?: unknown;
            }
          | undefined;
        if (cr && !imageUrl) {
          const thumbs = cr.thumbnail?.thumbnails ?? [];
          const bestThumb = [...thumbs].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
          if (bestThumb?.url) {
            imageUrl = bestThumb.url.startsWith('//') ? `https:${bestThumb.url}` : bestThumb.url;
          }
          const sub = readRunsText(cr.subscriberCountText).trim();
          if (sub) subscriberText = sub;
        }

        // Playlist / Album releases
        const pr = item.playlistRenderer as
          | {
              playlistId?: string;
              title?: unknown;
              videoCount?: string;
              longBylineText?: unknown;
              thumbnails?: Array<{ thumbnails?: Array<{ url?: string; width?: number }> }>;
            }
          | undefined;
        if (pr?.playlistId && !seenReleaseIds.has(pr.playlistId) && releases.length < 10) {
          seenReleaseIds.add(pr.playlistId);
          const relTitle = readRunsText(pr.title).trim();
          const thumbs = pr.thumbnails?.[0]?.thumbnails ?? [];
          const bestThumb = [...thumbs].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
          const countNum = pr.videoCount ? Number(pr.videoCount.replace(/[^\d]/g, '')) : NaN;
          if (relTitle) {
            releases.push({
              id: pr.playlistId,
              title: relTitle,
              subtitle: readRunsText(pr.longBylineText).trim() || null,
              artworkUrl: bestThumb?.url ?? null,
              url: `https://www.youtube.com/playlist?list=${pr.playlistId}`,
              trackCount: Number.isFinite(countNum) && countNum > 0 ? countNum : null,
            });
          }
        }

        // Video / Track results
        const vr = item.videoRenderer as
          | {
              videoId?: string;
              title?: unknown;
              ownerText?: unknown;
              longBylineText?: unknown;
              lengthText?: unknown;
              viewCountText?: unknown;
              shortViewCountText?: unknown;
              publishedTimeText?: unknown;
              thumbnail?: { thumbnails?: NextRendererThumb[] };
              badges?: Array<{ metadataBadgeRenderer?: { style?: string } }>;
            }
          | undefined;

        if (!vr?.videoId || seenVideoIds.has(vr.videoId) || tracks.length >= limit) continue;
        seenVideoIds.add(vr.videoId);

        const title = readRunsText(vr.title).trim();
        if (!title) continue;
        const author = (
          readRunsText(vr.ownerText) ||
          readRunsText(vr.longBylineText) ||
          trimmed
        ).trim();
        const lengthStr = readRunsText(vr.lengthText).trim();
        const durationMs = parseYoutubeDurationMs(lengthStr);
        const isLiveBadge = Boolean(
          vr.badges?.some((b) =>
            b.metadataBadgeRenderer?.style?.toLowerCase().includes('live'),
          ),
        );
        const isStream = isLiveBadge;
        if (isStream || durationMs > 20 * 60 * 1000) continue;

        const viewText =
          readRunsText(vr.viewCountText).trim() || readRunsText(vr.shortViewCountText).trim();
        const viewCount = parseYoutubeViewCount(viewText);
        const publishedLabel = readRunsText(vr.publishedTimeText).trim() || null;
        const publishedDaysAgo = parsePublishedDaysAgo(publishedLabel);
        const artworkUrl = pickBestThumb(vr.videoId, vr.thumbnail?.thumbnails);

        tracks.push({
          track: {
            encoded: '',
            identifier: vr.videoId,
            title,
            author,
            durationMs,
            isStream: false,
            isSeekable: true,
            uri: `https://www.youtube.com/watch?v=${vr.videoId}`,
            artworkUrl,
            source: 'ytmusic',
            isrc: null,
            localPath: null,
            requester: null,
          },
          viewCount,
          publishedLabel,
          publishedDaysAgo,
        });
      }
    }

    if (!imageUrl && tracks.length > 0) {
      imageUrl = tracks[0].track.artworkUrl ?? null;
    }

    return { imageUrl, subscriberText, tracks, releases };
  } catch (err) {
    log.debug(`fetchYoutubeArtistData failed for "${trimmed}":`, err);
    return empty;
  }
}

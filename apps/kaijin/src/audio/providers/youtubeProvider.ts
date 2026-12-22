import fs from 'node:fs';
import path from 'node:path';
import { Innertube, UniversalCache, type Types } from 'youtubei.js';
import {
  parseCanonicalTrackId,
  sanitizeArtistName,
  toCanonicalTrackId,
  type Track,
} from '@kaijin-re-zero/shared';
import {
  extractYoutubeVideoId,
  fastYoutubeSearch,
  fetchYoutubeArtistData,
  fetchYoutubeRelatedTracks,
  parsePublishedDaysAgo,
  parseYoutubeViewCount,
  resolveYoutubeAudioStreamFast,
} from '../../services/fastYoutubeService.js';
import { createLogger } from '../../utils/logger.js';
import {
  computeSafeStreamExpiry,
  type ArtistRemoteData,
  type ArtistRemoteRelease,
  type ArtistRemoteTrack,
  type PreferAudioFormat,
  type ProviderUrlResolution,
  type ResolvedAudioStream,
} from '../types.js';

const log = createLogger('audio:youtube-provider');

const CLIENT_USER_AGENTS: Record<string, string> = {
  ANDROID_VR:
    'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  VISIONOS:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  IOS: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
  ANDROID: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
  TV_EMBEDDED:
    'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
  WEB: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const STREAM_CLIENT_ORDER: readonly Types.InnerTubeClient[] = [
  'VISIONOS',
  'ANDROID_VR',
  'IOS',
  'ANDROID',
  'TV_EMBEDDED',
  'WEB',
];

export interface YoutubeProviderOptions {
  cacheDir?: string;
  /** Optional custom Innertube factory for unit tests. */
  createInnertube?: () => Promise<Innertube>;
}

function upgradeGoogleThumbnail(url: string | null | undefined, size = 544): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.includes('lh3.googleusercontent.com')) {
    return trimmed.replace(/=w\d+-h\d+[^&\s]*/i, `=w${size}-h${size}-l90-rj`);
  }
  return trimmed;
}

function pickBestThumbnail(
  thumbs: ReadonlyArray<{ url?: string; width?: number; height?: number }> | undefined,
  fallbackVideoId?: string,
): string | null {
  const list = (thumbs ?? []).filter(
    (t): t is { url: string; width?: number; height?: number } =>
      typeof t?.url === 'string' && t.url.trim().length > 0,
  );
  if (list.length > 0) {
    const googleSquare = list
      .filter(
        (t) =>
          t.url.includes('lh3.googleusercontent.com') &&
          typeof t.width === 'number' &&
          typeof t.height === 'number' &&
          t.width === t.height,
      )
      .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
    if (googleSquare) {
      return upgradeGoogleThumbnail(googleSquare.url, 544);
    }

    const bestGoogle = list
      .filter((t) => t.url.includes('lh3.googleusercontent.com'))
      .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
    if (bestGoogle) {
      return upgradeGoogleThumbnail(bestGoogle.url, 544);
    }

    const largest = [...list].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
    if (largest) {
      return largest.url;
    }
  }
  if (fallbackVideoId) {
    return `https://i.ytimg.com/vi/${fallbackVideoId}/hqdefault.jpg`;
  }
  return null;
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

function rankAudioFormat(
  format: { itag?: number; mime_type?: string },
  prefer: PreferAudioFormat,
): number {
  const mime = (format.mime_type ?? '').toLowerCase();
  const itag = format.itag ?? 0;
  const isOpus = mime.includes('opus') || mime.includes('webm') || itag === 251 || itag === 250 || itag === 249;
  const isAac = mime.includes('mp4a') || mime.includes('mp4') || itag === 140 || itag === 139 || itag === 141;

  if (prefer === 'aac') {
    if (itag === 140) return 500;
    if (isAac) return 400;
    if (itag === 251) return 300;
    if (isOpus) return 200;
    return 100;
  }

  // Prefer 48 kHz Opus (itag 251 / webm) -> other Opus -> AAC m4a (itag 140)
  if (itag === 251) return 500;
  if (isOpus) return 400;
  if (itag === 140) return 300;
  if (isAac) return 200;
  return 100;
}

function parseDurationTextMs(text: string | undefined): number {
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

function readTextLike(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (!val || typeof val !== 'object') return '';
  const obj = val as { text?: unknown; toString?: () => string };
  if (typeof obj.text === 'string') return obj.text.trim();
  if (typeof obj.toString === 'function') {
    const str = obj.toString();
    if (str && str !== '[object Object]') return str.trim();
  }
  return '';
}

function withAbortRace<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (timeoutMs && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return promise;

  const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  if (combined.aborted) {
    return Promise.reject(combined.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(combined.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    combined.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        combined.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        combined.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function parseMusicListItemToTrack(
  rawItem: unknown,
  source: 'ytmusic' | 'youtube' = 'ytmusic',
): { track: Track; viewCount: number | null } | null {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const item = rawItem as {
    id?: string;
    title?: unknown;
    name?: unknown;
    duration?: { seconds?: number; text?: string };
    album?: { name?: string };
    artists?: Array<{ name?: string; channel_id?: string; endpoint?: { payload?: { browseId?: string } } }>;
    authors?: Array<{ name?: string; channel_id?: string; endpoint?: { payload?: { browseId?: string } } }>;
    author?: { name?: string; channel_id?: string; endpoint?: { payload?: { browseId?: string } } };
    views?: string;
    thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
    thumbnail?: { contents?: Array<{ url?: string; width?: number; height?: number }> };
    flex_columns?: Array<{ title?: unknown }>;
    fixed_columns?: Array<{ title?: unknown }>;
    overlay?: { content?: { endpoint?: { payload?: { videoId?: string } } } };
    endpoint?: { payload?: { videoId?: string } };
  };

  const videoId =
    item.id ??
    item.endpoint?.payload?.videoId ??
    item.overlay?.content?.endpoint?.payload?.videoId;
  if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;

  const title = readTextLike(item.title) || readTextLike(item.name);
  if (!title) return null;

  const artistList = item.artists?.length
    ? item.artists
    : item.authors?.length
      ? item.authors
      : item.author
        ? [item.author]
        : [];
  const artistNames = artistList
    .map((a) => a.name?.trim())
    .filter((n): n is string => Boolean(n));
  const author = artistNames.length > 0 ? artistNames.join(', ') : 'Unknown Artist';
  const artistBrowseId =
    artistList[0]?.channel_id ?? artistList[0]?.endpoint?.payload?.browseId ?? null;

  const durationSec = item.duration?.seconds;
  let durationMs =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? Math.round(durationSec * 1000)
      : parseDurationTextMs(item.duration?.text);

  if (durationMs <= 0) {
    const colTexts = [
      ...(item.fixed_columns ?? []).map((c) => readTextLike(c?.title)),
      ...(item.flex_columns ?? []).map((c) => readTextLike(c?.title)),
    ];
    for (const txt of colTexts) {
      const m = /\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b/.exec(txt);
      if (m?.[0]) {
        const parsedDur = parseDurationTextMs(m[0]);
        if (parsedDur > 0) {
          durationMs = parsedDur;
          break;
        }
      }
    }
  }

  const thumbs = item.thumbnails ?? item.thumbnail?.contents;
  const artworkUrl = pickBestThumbnail(thumbs, videoId);
  const viewCount = parseYoutubeViewCount(item.views);

  const track: Track = {
    encoded: '',
    identifier: toCanonicalTrackId(source, videoId),
    title,
    author,
    durationMs,
    isStream: false,
    isSeekable: true,
    uri:
      source === 'ytmusic'
        ? `https://music.youtube.com/watch?v=${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`,
    artworkUrl,
    source,
    isrc: null,
    album: item.album?.name?.trim() || null,
    artistBrowseId,
    localPath: null,
    requester: null,
  };

  return { track, viewCount };
}

export function isYoutubeUrlString(input: string): boolean {
  try {
    const parsed = new URL(input.trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'youtu.be' || host.endsWith('youtube.com');
  } catch {
    return false;
  }
}

/**
 * Primary in-process YouTube & YouTube Music engine powered by `youtubei.js` v18.3+.
 */
export class YoutubeProvider {
  private innertube: Innertube | null = null;
  private initPromise: Promise<Innertube | null> | null = null;
  private ready = false;
  private lastInitError: string | null = null;

  constructor(private readonly options: YoutubeProviderOptions = {}) {}

  isReady(): boolean {
    return this.ready && this.innertube !== null;
  }

  getLastError(): string | null {
    return this.lastInitError;
  }

  /**
   * Initializes `Innertube` once using `UniversalCache` on disk for fast subsequent startups.
   * Never throws on offline boot — returns `null` after `timeoutMs` so the app stays responsive.
   */
  async init(timeoutMs = 3500): Promise<Innertube | null> {
    if (this.innertube) return this.innertube;
    if (this.initPromise) {
      return withAbortRace(this.initPromise, undefined, timeoutMs).catch(() => this.innertube);
    }

    const createTask = (async (): Promise<Innertube | null> => {
      try {
        let client: Innertube;
        if (this.options.createInnertube) {
          client = await this.options.createInnertube();
        } else {
          if (this.options.cacheDir) {
            fs.mkdirSync(this.options.cacheDir, { recursive: true });
          }
          const cache = this.options.cacheDir
            ? new UniversalCache(true, this.options.cacheDir)
            : new UniversalCache(false);
          client = await Innertube.create({
            cache,
            lang: 'en',
            location: 'US',
            generate_session_locally: true,
            retrieve_player: false,
          });
        }
        this.innertube = client;
        this.ready = true;
        this.lastInitError = null;
        log.info('youtubei.js Innertube initialized');
        return client;
      } catch (err) {
        this.lastInitError = err instanceof Error ? err.message : String(err);
        this.ready = false;
        log.warn(`youtubei.js Innertube init failed: ${this.lastInitError}`);
        return null;
      } finally {
        if (!this.innertube) {
          this.initPromise = null;
        }
      }
    })();

    this.initPromise = createTask;
    return withAbortRace(createTask, undefined, timeoutMs).catch((err) => {
      this.lastInitError = err instanceof Error ? err.message : String(err);
      log.warn(`youtubei.js Innertube init timed out (${timeoutMs}ms) — continuing in background`);
      return this.innertube;
    });
  }

  /**
   * Searches YouTube Music (`type: 'song'`) or standard YouTube (`type: 'video'`),
   * returning canonical `yt:<videoId>` tracks with high-res artwork & `artistBrowseId`.
   */
  async search(
    query: string,
    type: 'ytmusic' | 'youtube' = 'ytmusic',
    limit = 15,
    signal?: AbortSignal,
  ): Promise<Track[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const clamped = Math.max(1, Math.min(50, limit));

    const yt = await this.init(3000);
    if (yt) {
      try {
        if (type === 'ytmusic') {
          const musicRes = await withAbortRace(
            yt.music.search(trimmed, { type: 'song' }),
            signal,
            6000,
          );
          const tracks: Track[] = [];
          const seen = new Set<string>();

          const songItems = musicRes.songs?.contents ?? [];
          for (const item of songItems) {
            const parsed = parseMusicListItemToTrack(item, 'ytmusic');
            if (!parsed || seen.has(parsed.track.identifier)) continue;
            seen.add(parsed.track.identifier);
            tracks.push(parsed.track);
            if (tracks.length >= clamped) return tracks;
          }

          // Inspect other shelves in case YT Music grouped results under MusicShelf
          for (const shelf of musicRes.contents ?? []) {
            const contents = (shelf as { contents?: unknown[] }).contents;
            if (!Array.isArray(contents)) continue;
            for (const item of contents) {
              const parsed = parseMusicListItemToTrack(item, 'ytmusic');
              if (!parsed || seen.has(parsed.track.identifier)) continue;
              seen.add(parsed.track.identifier);
              tracks.push(parsed.track);
              if (tracks.length >= clamped) return tracks;
            }
          }

          if (tracks.length > 0) return tracks;
        }

        // Standard YouTube search (also used as fallback when YT Music song shelf is empty)
        const stdRes = await withAbortRace(
          yt.search(trimmed, { type: 'video' }),
          signal,
          6000,
        );
        const tracks: Track[] = [];
        const seen = new Set<string>();
        for (const raw of stdRes.videos ?? []) {
          const vid = raw as {
            id?: string;
            video_id?: string;
            title?: unknown;
            author?: { name?: string; id?: string };
            duration?: { seconds?: number; text?: string };
            thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
            is_live?: boolean;
          };
          const videoId = vid.id ?? vid.video_id;
          if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
          const canonicalId = toCanonicalTrackId(type, videoId);
          if (seen.has(canonicalId)) continue;
          seen.add(canonicalId);

          const title = readTextLike(vid.title);
          if (!title) continue;
          const author = vid.author?.name?.trim() || 'Unknown Artist';
          const durationMs =
            typeof vid.duration?.seconds === 'number' && vid.duration.seconds > 0
              ? Math.round(vid.duration.seconds * 1000)
              : parseDurationTextMs(vid.duration?.text);
          const isStream = Boolean(vid.is_live);

          tracks.push({
            encoded: '',
            identifier: canonicalId,
            title,
            author,
            durationMs,
            isStream,
            isSeekable: !isStream,
            uri: `https://www.youtube.com/watch?v=${videoId}`,
            artworkUrl: pickBestThumbnail(vid.thumbnails, videoId),
            source: type,
            isrc: null,
            album: null,
            artistBrowseId: vid.author?.id ?? null,
            localPath: null,
            requester: null,
          });
          if (tracks.length >= clamped) return tracks;
        }
        if (tracks.length > 0) return tracks;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`youtubei.js search fallback to fast HTML search for "${trimmed}":`, err);
      }
    }

    // Fallback: direct fast HTML search
    const fallbackTracks = await fastYoutubeSearch(trimmed, clamped, type);
    return fallbackTracks.map((t) => ({
      ...t,
      identifier: toCanonicalTrackId(type, t.identifier),
    }));
  }

  /**
   * Resolves a YouTube or YouTube Music URL (video, short, live, playlist, or album).
   */
  async resolveUrl(url: string, signal?: AbortSignal): Promise<ProviderUrlResolution> {
    const trimmed = url.trim();
    const isMusicHost = /^https?:\/\/music\.youtube\.com/i.test(trimmed);
    const source: 'ytmusic' | 'youtube' = isMusicHost ? 'ytmusic' : 'youtube';

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return { source, loadType: 'empty', playlistName: null, tracks: [] };
    }

    const yt = await this.init(3500);
    const listId = parsedUrl.searchParams.get('list');
    const videoId = extractYoutubeVideoId(trimmed);

    // 1. Playlist URL (/playlist?list=... or list without videoId or explicit non-RD playlist)
    if (yt && listId && (parsedUrl.pathname.startsWith('/playlist') || !videoId)) {
      try {
        const playlist = await withAbortRace(yt.getPlaylist(listId), signal, 8000);
        const tracks: Track[] = [];
        const seen = new Set<string>();

        const collectItems = (items: ReadonlyArray<unknown>) => {
          for (const raw of items) {
            const item = raw as {
              id?: string;
              title?: unknown;
              author?: { name?: string; id?: string };
              duration?: { seconds?: number; text?: string };
              thumbnails?: Array<{ url?: string; width?: number; height?: number }>;
              is_live?: boolean;
            };
            const id = item.id;
            if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) continue;
            const canonicalId = toCanonicalTrackId(source, id);
            if (seen.has(canonicalId)) continue;
            seen.add(canonicalId);

            const title = readTextLike(item.title);
            if (!title) continue;
            const durationMs =
              typeof item.duration?.seconds === 'number' && item.duration.seconds > 0
                ? Math.round(item.duration.seconds * 1000)
                : parseDurationTextMs(item.duration?.text);
            const isStream = Boolean(item.is_live);

            tracks.push({
              encoded: '',
              identifier: canonicalId,
              title,
              author: item.author?.name?.trim() || 'Unknown Artist',
              durationMs,
              isStream,
              isSeekable: !isStream,
              uri: isMusicHost
                ? `https://music.youtube.com/watch?v=${id}`
                : `https://www.youtube.com/watch?v=${id}`,
              artworkUrl: pickBestThumbnail(item.thumbnails, id),
              source,
              isrc: null,
              album: null,
              artistBrowseId: item.author?.id ?? null,
              localPath: null,
              requester: null,
            });
          }
        };

        collectItems(playlist.items ?? []);
        let current = playlist;
        let pages = 0;
        while (current.has_continuation && pages < 3 && tracks.length < 200) {
          if (signal?.aborted) break;
          current = await withAbortRace(current.getContinuation(), signal, 6000);
          collectItems(current.items ?? []);
          pages += 1;
        }

        if (tracks.length > 0) {
          return {
            source,
            loadType: 'playlist',
            playlistName: playlist.info?.title?.trim() || 'YouTube Playlist',
            tracks,
          };
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`youtubei.js getPlaylist failed for ${listId}:`, err);
      }
    }

    // 2. YT Music Album browse URL (music.youtube.com/browse/MPREb_...)
    const browseMatch = /^\/browse\/(MPREb_[A-Za-z0-9_-]+)/.exec(parsedUrl.pathname);
    if (yt && browseMatch?.[1]) {
      try {
        const album = await withAbortRace(yt.music.getAlbum(browseMatch[1]), signal, 8000);
        const tracks: Track[] = [];
        const albumTitle = readTextLike((album.header as { title?: unknown })?.title) || 'YouTube Music Album';
        for (const item of album.contents ?? []) {
          const parsed = parseMusicListItemToTrack(item, 'ytmusic');
          if (parsed) {
            tracks.push({
              ...parsed.track,
              album: parsed.track.album ?? albumTitle,
            });
          }
        }
        if (tracks.length > 0) {
          return {
            source: 'ytmusic',
            loadType: 'playlist',
            playlistName: albumTitle,
            tracks,
          };
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`youtubei.js getAlbum failed for ${browseMatch[1]}:`, err);
      }
    }

    // 3. Single video URL
    if (videoId) {
      if (yt) {
        try {
          const info = await withAbortRace(
            yt.getBasicInfo(videoId, { client: 'ANDROID_VR' }),
            signal,
            6000,
          );
          const basic = info.basic_info;
          const title = basic.title?.trim() || 'YouTube Track';
          const author = basic.author?.trim() || basic.channel?.name?.trim() || 'Unknown Artist';
          const durationMs =
            typeof basic.duration === 'number' && basic.duration > 0
              ? Math.round(basic.duration * 1000)
              : 0;
          const isStream = Boolean(basic.is_live);

          return {
            source,
            loadType: 'track',
            playlistName: null,
            tracks: [
              {
                encoded: '',
                identifier: toCanonicalTrackId(source, videoId),
                title,
                author,
                durationMs,
                isStream,
                isSeekable: !isStream,
                uri: isMusicHost
                  ? `https://music.youtube.com/watch?v=${videoId}`
                  : `https://www.youtube.com/watch?v=${videoId}`,
                artworkUrl: pickBestThumbnail(basic.thumbnail, videoId),
                source,
                isrc: null,
                album: null,
                artistBrowseId: basic.channel_id ?? basic.channel?.id ?? null,
                localPath: null,
                requester: null,
              },
            ],
          };
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') throw err;
          log.debug(`youtubei.js getBasicInfo failed for ${videoId}:`, err);
        }
      }

      // Minimal oEmbed fallback when Innertube is unavailable
      try {
        const oembedRes = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
          { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000) },
        );
        if (oembedRes.ok) {
          const meta = (await oembedRes.json()) as {
            title?: string;
            author_name?: string;
            thumbnail_url?: string;
          };
          return {
            source,
            loadType: 'track',
            playlistName: null,
            tracks: [
              {
                encoded: '',
                identifier: toCanonicalTrackId(source, videoId),
                title: meta.title?.trim() || 'YouTube Track',
                author: meta.author_name?.trim() || 'Unknown Artist',
                durationMs: 0,
                isStream: false,
                isSeekable: true,
                uri: `https://www.youtube.com/watch?v=${videoId}`,
                artworkUrl: meta.thumbnail_url ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                source,
                isrc: null,
                album: null,
                artistBrowseId: null,
                localPath: null,
                requester: null,
              },
            ],
          };
        }
      } catch {
        // Ignore oEmbed failure
      }
    }

    return { source, loadType: 'empty', playlistName: null, tracks: [] };
  }

  /**
   * Fetches structured artist metadata, top songs with play counts, avatar, banner,
   * and releases via `innertube.music.getArtist(browseId)` with fallback to YouTube search.
   */
  async getArtist(
    artistName: string,
    browseId?: string | null,
    limit = 25,
    signal?: AbortSignal,
  ): Promise<ArtistRemoteData> {
    const cleanName = sanitizeArtistName(artistName);
    const yt = await this.init(3000);

    if (yt && cleanName && cleanName !== 'Unknown Artist') {
      try {
        let targetBrowseId = browseId?.trim() || null;

        if (!targetBrowseId) {
          const searchRes = await withAbortRace(
            yt.music.search(cleanName, { type: 'artist' }),
            signal,
            5000,
          );
          const firstArtist = searchRes.artists?.contents?.[0] as
            | { id?: string; endpoint?: { payload?: { browseId?: string } } }
            | undefined;
          targetBrowseId = firstArtist?.id ?? firstArtist?.endpoint?.payload?.browseId ?? null;
        }

        if (targetBrowseId) {
          const artist = await withAbortRace(yt.music.getArtist(targetBrowseId), signal, 6000);
          const header = artist.header as
            | {
                title?: unknown;
                thumbnail?: { contents?: Array<{ url?: string; width?: number; height?: number }> };
                subscription_button?: {
                  subscribe_accessibility?: { accessibility_data?: { label?: string } };
                  subscriber_count_text?: unknown;
                };
                subscribers?: unknown;
              }
            | undefined;

          const headerThumbs = header?.thumbnail?.contents ?? [];
          const sortedThumbs = [...headerThumbs]
            .filter((t): t is { url: string; width?: number; height?: number } => Boolean(t.url))
            .sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
          const bannerUrl = sortedThumbs[0]?.url ?? null;
          const imageUrl = bannerUrl ? upgradeGoogleThumbnail(bannerUrl, 544) : null;

          let subscriberText: string | null = null;
          const subLabel =
            readTextLike(header?.subscribers) ||
            readTextLike(header?.subscription_button?.subscriber_count_text) ||
            header?.subscription_button?.subscribe_accessibility?.accessibility_data?.label ||
            '';
          if (subLabel) {
            const cleanedSub = subLabel.replace(/^subscribe\s+to\s+[^,]+,?\s*/i, '').trim();
            if (/\d/.test(cleanedSub)) {
              subscriberText = cleanedSub;
            }
          }

          const tracks: ArtistRemoteTrack[] = [];
          const seenTrackIds = new Set<string>();
          const releases: ArtistRemoteRelease[] = [];
          const seenReleaseIds = new Set<string>();

          const addSongItem = (raw: unknown) => {
            const parsed = parseMusicListItemToTrack(raw, 'ytmusic');
            if (!parsed || seenTrackIds.has(parsed.track.identifier)) return;
            seenTrackIds.add(parsed.track.identifier);
            tracks.push({
              track: {
                ...parsed.track,
                artistBrowseId: parsed.track.artistBrowseId ?? targetBrowseId,
              },
              viewCount: parsed.viewCount,
              publishedLabel: null,
              publishedDaysAgo: null,
            });
          };

          for (const section of artist.sections ?? []) {
            const sec = section as {
              type?: string;
              title?: unknown;
              header?: { title?: unknown };
              contents?: unknown[];
            };
            const sectionTitle = (readTextLike(sec.header?.title) || readTextLike(sec.title)).toLowerCase();
            const contents = Array.isArray(sec.contents) ? sec.contents : [];

            if (sec.type === 'MusicShelf' || sectionTitle.includes('song')) {
              for (const item of contents) {
                addSongItem(item);
                if (tracks.length >= limit) break;
              }
            } else if (
              sectionTitle.includes('album') ||
              sectionTitle.includes('single') ||
              sectionTitle.includes('ep')
            ) {
              for (const rawRel of contents) {
                const rel = rawRel as {
                  id?: string;
                  title?: unknown;
                  subtitle?: unknown;
                  year?: string;
                  thumbnail?: Array<{ url?: string; width?: number; height?: number }>;
                  endpoint?: { payload?: { browseId?: string; playlistId?: string } };
                };
                const relId =
                  rel.id ?? rel.endpoint?.payload?.browseId ?? rel.endpoint?.payload?.playlistId;
                const relTitle = readTextLike(rel.title);
                if (!relId || !relTitle || seenReleaseIds.has(relId)) continue;
                seenReleaseIds.add(relId);

                const relSubtitle = readTextLike(rel.subtitle) || rel.year || null;
                const relUrl = rel.endpoint?.payload?.browseId
                  ? `https://music.youtube.com/browse/${rel.endpoint.payload.browseId}`
                  : rel.endpoint?.payload?.playlistId
                    ? `https://music.youtube.com/playlist?list=${rel.endpoint.payload.playlistId}`
                    : null;

                releases.push({
                  id: relId,
                  title: relTitle,
                  subtitle: relSubtitle,
                  artworkUrl: pickBestThumbnail(rel.thumbnail),
                  url: relUrl,
                  trackCount: null,
                });
                if (releases.length >= 12) break;
              }
            }
          }

          // Expand top songs via getAllSongs() when shelf only had top 5
          if (tracks.length < limit && typeof artist.getAllSongs === 'function') {
            try {
              const allSongsShelf = await withAbortRace(artist.getAllSongs(), signal, 3500);
              const allItems = (allSongsShelf as { contents?: unknown[] } | undefined)?.contents ?? [];
              for (const item of allItems) {
                addSongItem(item);
                if (tracks.length >= limit) break;
              }
            } catch {
              // Optional expansion failed; keep top songs from artist page
            }
          }

          if (tracks.length > 0 || releases.length > 0) {
            return {
              browseId: targetBrowseId,
              imageUrl,
              bannerUrl,
              subscriberText,
              tracks: tracks.slice(0, limit),
              releases: releases.slice(0, 12),
            };
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`youtubei.js getArtist fallback for "${artistName}":`, err);
      }
    }

    // Fallback to fast InnerTube search artist scrape
    const fallback = await fetchYoutubeArtistData(cleanName, limit);
    return {
      browseId: browseId ?? null,
      imageUrl: fallback.imageUrl,
      bannerUrl: null,
      subscriberText: fallback.subscriberText,
      tracks: fallback.tracks.map((item) => ({
        ...item,
        track: {
          ...item.track,
          identifier: toCanonicalTrackId(item.track.source, item.track.identifier),
        },
        publishedDaysAgo:
          item.publishedDaysAgo ?? parsePublishedDaysAgo(item.publishedLabel),
      })),
      releases: fallback.releases,
    };
  }

  /**
   * Returns related / Up Next radio tracks via `innertube.music.getUpNext` with watch-next fallback.
   */
  async getUpNext(videoIdOrCanonical: string, limit = 12, signal?: AbortSignal): Promise<Track[]> {
    const rawId =
      extractYoutubeVideoId(videoIdOrCanonical) ??
      parseCanonicalTrackId(videoIdOrCanonical).rawId;
    if (!rawId || !/^[A-Za-z0-9_-]{11}$/.test(rawId)) return [];

    const clamped = Math.max(1, Math.min(25, limit));
    const yt = await this.init(3000);

    if (yt) {
      try {
        const panel = await withAbortRace(yt.music.getUpNext(rawId, true), signal, 5000);
        const tracks: Track[] = [];
        const seen = new Set<string>([toCanonicalTrackId('ytmusic', rawId)]);

        for (const raw of panel?.contents ?? []) {
          const item = raw as {
            video_id?: string;
            title?: unknown;
            author?: string;
            artists?: Array<{ name?: string; channel_id?: string }>;
            duration?: { seconds?: number; text?: string };
            thumbnail?: Array<{ url?: string; width?: number; height?: number }>;
            primary?: {
              video_id?: string;
              title?: unknown;
              author?: string;
              artists?: Array<{ name?: string; channel_id?: string }>;
              duration?: { seconds?: number; text?: string };
              thumbnail?: Array<{ url?: string; width?: number; height?: number }>;
            };
          };
          const node = item.primary ?? item;
          const vid = node.video_id;
          if (!vid || !/^[A-Za-z0-9_-]{11}$/.test(vid)) continue;
          const canonicalId = toCanonicalTrackId('ytmusic', vid);
          if (seen.has(canonicalId)) continue;
          seen.add(canonicalId);

          const title = readTextLike(node.title);
          if (!title) continue;
          const author =
            node.artists?.map((a) => a.name).filter(Boolean).join(', ') ||
            readTextLike(node.author) ||
            'Unknown Artist';
          const durationMs =
            typeof node.duration?.seconds === 'number' && node.duration.seconds > 0
              ? Math.round(node.duration.seconds * 1000)
              : parseDurationTextMs(node.duration?.text);
          if (durationMs > 15 * 60 * 1000) continue;

          tracks.push({
            encoded: '',
            identifier: canonicalId,
            title,
            author,
            durationMs,
            isStream: false,
            isSeekable: true,
            uri: `https://music.youtube.com/watch?v=${vid}`,
            artworkUrl: pickBestThumbnail(node.thumbnail, vid),
            source: 'ytmusic',
            isrc: null,
            album: null,
            artistBrowseId: node.artists?.[0]?.channel_id ?? null,
            localPath: null,
            requester: null,
          });
          if (tracks.length >= clamped) return tracks;
        }
        if (tracks.length > 0) return tracks;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        log.debug(`youtubei.js getUpNext fallback for ${rawId}:`, err);
      }
    }

    const fallback = await fetchYoutubeRelatedTracks(rawId, clamped);
    return fallback.map((t) => ({
      ...t,
      identifier: toCanonicalTrackId(t.source, t.identifier),
    }));
  }

  /**
   * Resolves a direct playable YouTube audio stream via `youtubei.js` across reliable clients
   * (`ANDROID_VR`, `VISIONOS`, `IOS`, `ANDROID`, `TV_EMBEDDED`, `WEB`), deciphering with
   * `format.decipher(innertube.session.player)` and setting safe expiry (`expire - 15m`).
   */
  async resolveAudioStream(
    videoIdOrUri: string,
    opts: { preferFormat?: PreferAudioFormat; forceRefreshVisitorData?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream | null> {
    const parsedId = parseCanonicalTrackId(videoIdOrUri);
    const videoId =
      extractYoutubeVideoId(videoIdOrUri) ??
      (parsedId.prefix === 'yt' ? extractYoutubeVideoId(parsedId.rawId) : null);
    if (!videoId) return null;

    const prefer: PreferAudioFormat = opts.preferFormat === 'aac' ? 'aac' : 'opus';

    // 1. Primary fast path (real runtime): direct InnerTube VISIONOS with real sw.js_data visitorData.
    // Returns unrestricted 48 kHz Opus (itag 251) with full-file HTTP 206 Range support (~70-120ms),
    // avoiding youtubei.js UniversalCache synthetic-visitorData LOGIN_REQUIRED -> IOS 1 MiB fallbacks.
    let cappedFallback: ResolvedAudioStream | null = null;
    if (!this.options.createInnertube) {
      try {
        const fast = await resolveYoutubeAudioStreamFast(videoId, {
          preferFormat: prefer,
          forceRefreshVisitorData: opts.forceRefreshVisitorData,
          signal,
        });
        if (fast) {
          const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(fast.url);
          const fastStream: ResolvedAudioStream = {
            url: fast.url,
            userAgent: fast.userAgent,
            contentType: fast.contentType,
            ...(fast.contentLength !== undefined ? { contentLength: fast.contentLength } : {}),
            ...(fast.itag !== undefined ? { itag: fast.itag } : {}),
            ...(fast.codec !== undefined ? { codec: fast.codec } : {}),
            ...(fast.bitrateKbps !== undefined ? { bitrateKbps: fast.bitrateKbps } : {}),
            ...(fast.sampleRate !== undefined ? { sampleRate: fast.sampleRate } : {}),
            loudnessDb: fast.loudnessDb ?? null,
            ...(fast.clientName !== undefined ? { clientName: fast.clientName } : {}),
            sourceProvider: 'innertube-fast',
            expiresAt,
            ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
            ...(fast.cappedAt1MiB ? { cappedAt1MiB: true } : {}),
          };
          if (!fast.cappedAt1MiB) {
            return fastStream;
          }
          cappedFallback = fastStream;
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        log.debug(`fast InnerTube primary failed for ${videoId}, falling back to youtubei.js:`, err);
      }
    }

    const yt = await this.init(3000);

    if (yt) {
      for (const clientName of STREAM_CLIENT_ORDER) {
        if (signal?.aborted) {
          throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        try {
          const info = await withAbortRace(
            yt.getBasicInfo(videoId, { client: clientName }),
            signal,
            5000,
          );
          if (info.playability_status?.status && info.playability_status.status !== 'OK') {
            continue;
          }

          const adaptive = info.streaming_data?.adaptive_formats ?? [];
          const audioFormats = adaptive.filter(
            (f) =>
              f.has_audio &&
              !f.has_video &&
              typeof f.mime_type === 'string' &&
              isElectronCompatibleAudioMime(f.mime_type) &&
              Boolean(f.url || f.signature_cipher || f.cipher),
          );

          if (audioFormats.length === 0) continue;

          audioFormats.sort((a, b) => {
            const rankDiff = rankAudioFormat(b, prefer) - rankAudioFormat(a, prefer);
            if (rankDiff !== 0) return rankDiff;
            return (b.average_bitrate ?? b.bitrate ?? 0) - (a.average_bitrate ?? a.bitrate ?? 0);
          });

          for (const candidate of audioFormats.slice(0, 3)) {
            let resolvedUrl = candidate.url ?? '';
            if (!resolvedUrl || candidate.signature_cipher || candidate.cipher) {
              try {
                resolvedUrl = await candidate.decipher(yt.session.player);
              } catch (decipherErr) {
                log.debug(`format.decipher failed on ${clientName} itag ${candidate.itag}:`, decipherErr);
                continue;
              }
            }
            if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) continue;

            const contentType = candidate.mime_type.split(';')[0]?.trim() || 'audio/webm';
            const lowerMime = candidate.mime_type.toLowerCase();
            const isOpus =
              lowerMime.includes('opus') ||
              lowerMime.includes('webm') ||
              candidate.itag === 251 ||
              candidate.itag === 250 ||
              candidate.itag === 249;
            const isAac =
              lowerMime.includes('mp4a') ||
              lowerMime.includes('mp4') ||
              candidate.itag === 140 ||
              candidate.itag === 139;

            const sampleRate =
              typeof candidate.audio_sample_rate === 'number' && candidate.audio_sample_rate > 0
                ? candidate.audio_sample_rate
                : isOpus
                  ? 48000
                  : 44100;
            const rawBps = candidate.average_bitrate ?? candidate.bitrate ?? 0;
            const bitrateKbps = rawBps > 0 ? Math.round(rawBps / 1000) : undefined;
            const contentLength =
              typeof candidate.content_length === 'number' &&
              Number.isSafeInteger(candidate.content_length) &&
              candidate.content_length > 0
                ? candidate.content_length
                : undefined;

            const loudnessRaw =
              candidate.loudness_db ??
              (info.player_config as { audio_config?: { loudness_db?: number } } | undefined)
                ?.audio_config?.loudness_db;
            const loudnessDb =
              typeof loudnessRaw === 'number' && Number.isFinite(loudnessRaw) ? loudnessRaw : null;

            const { expiresAt, upstreamExpiresAt } = computeSafeStreamExpiry(resolvedUrl);
            const isCappedClient = clientName === 'ANDROID_VR' || clientName === 'IOS';

            const candidateStream: ResolvedAudioStream = {
              url: resolvedUrl,
              userAgent: CLIENT_USER_AGENTS[clientName] ?? CLIENT_USER_AGENTS.WEB,
              contentType,
              ...(contentLength !== undefined ? { contentLength } : {}),
              itag: candidate.itag,
              codec: isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : contentType,
              ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
              sampleRate,
              loudnessDb,
              clientName,
              sourceProvider: 'youtubei',
              expiresAt,
              ...(upstreamExpiresAt !== undefined ? { upstreamExpiresAt } : {}),
              ...(isCappedClient ? { cappedAt1MiB: true } : {}),
            };

            if (!isCappedClient || this.options.createInnertube) {
              return candidateStream;
            }
            if (!cappedFallback) {
              cappedFallback = candidateStream;
            }
            break;
          }
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') throw err;
          log.debug(`youtubei.js ${clientName} stream resolve failed for ${videoId}:`, err);
        }
      }
    }

    if (cappedFallback) {
      return cappedFallback;
    }

    return null;
  }
}

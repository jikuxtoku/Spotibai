import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { Agent } from 'undici';
import {
  parseCanonicalTrackId,
  type SearchSource,
  type Track,
} from '@kaijin-re-zero/shared';
import type { AudioSourceService } from '../../audio/audioSourceService.js';
import {
  HlsAssembler,
  HlsUpstreamError,
  type HlsAssembledAsset,
} from '../../audio/hlsAssembler.js';
import type { PreferAudioFormat, ResolvedAudioStream } from '../../audio/types.js';
import type { LocalMusicService } from '../../services/localMusicService.js';
import type { MediaCacheService } from '../../services/mediaCacheService.js';
import { badRequest, notFound, serviceUnavailable } from '../../utils/errors.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('bridge:audio-stream');

const upstreamAgent = new Agent({
  keepAliveTimeout: 30_000,
  connections: 8,
});

const UPSTREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB (~100s of 160 kbps Opus in one fetch)
const CAPPED_UPSTREAM_CHUNK_BYTES = 512 * 1024; // Safe 512 KB chunk for 1 MiB-capped fallback clients
const PER_CHUNK_TIMEOUT_MS = 12_000;
const RETRY_BACKOFF_MS = [200, 500] as const;
const RETRYABLE_HTTP_STATUSES = new Set([403, 410, 416, 500, 502, 503]);
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'EPIPE',
  'ECONNREFUSED',
]);
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export interface AudioStreamMeta {
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  contentLength: number | null;
}

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

const VALID_SOURCES = new Set<SearchSource>([
  'ytmusic',
  'youtube',
  'soundcloud',
  'spotify',
  'bandcamp',
  'local',
  'url',
]);

function normalizePrefer(raw?: string): PreferAudioFormat {
  return raw === 'aac' ? 'aac' : 'opus';
}

function isRefreshRequested(raw?: string): boolean {
  return raw === '1' || raw === 'true';
}

function getChunkBytesForStream(stream: Pick<ResolvedAudioStream, 'cappedAt1MiB'>): number {
  return stream.cappedAt1MiB ? CAPPED_UPSTREAM_CHUNK_BYTES : UPSTREAM_CHUNK_BYTES;
}

function buildBoundedRange(
  reqStart: number,
  reqEnd?: number,
  totalLength?: number,
  chunkBytes: number = UPSTREAM_CHUNK_BYTES,
): string {
  let end =
    reqEnd !== undefined
      ? Math.min(reqEnd, reqStart + chunkBytes - 1)
      : reqStart + chunkBytes - 1;
  if (totalLength && totalLength > 0 && reqStart < totalLength) {
    end = Math.min(end, totalLength - 1);
  }
  return `bytes=${reqStart}-${end}`;
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /\/(\d+)$/.exec(header.trim());
  if (!match?.[1]) return undefined;
  const total = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function inferLocalAudioMeta(
  filePath: string,
  sizeBytes: number,
  loudnessDb?: number | null,
): AudioStreamMeta {
  const ext = path.extname(filePath).toLowerCase();
  let codec: string;
  let bitrateKbps: number | null;
  let sampleRate: number | null;

  switch (ext) {
    case '.flac':
      codec = 'FLAC Lossless';
      bitrateKbps = 1000;
      sampleRate = 44100;
      break;
    case '.wav':
      codec = 'PCM WAV';
      bitrateKbps = 1411;
      sampleRate = 44100;
      break;
    case '.mp3':
      codec = 'MP3';
      bitrateKbps = 320;
      sampleRate = 44100;
      break;
    case '.m4a':
    case '.aac':
      codec = 'AAC';
      bitrateKbps = 256;
      sampleRate = 44100;
      break;
    case '.ogg':
    case '.opus':
    case '.webm':
      codec = 'Opus 48kHz';
      bitrateKbps = 160;
      sampleRate = 48000;
      break;
    default:
      codec = 'Local Audio';
      bitrateKbps = null;
      sampleRate = null;
      break;
  }

  return {
    codec,
    bitrateKbps,
    sampleRate,
    itag: null,
    loudnessDb: loudnessDb ?? null,
    contentLength: sizeBytes,
  };
}

function inferMetaFromResolvedStream(stream: ResolvedAudioStream): AudioStreamMeta {
  const ct = (stream.contentType || 'audio/webm').toLowerCase();
  const isOpus = ct.includes('webm') || ct.includes('opus') || ct.includes('ogg');
  const isAac = ct.includes('mp4') || ct.includes('aac');
  return {
    codec: stream.codec ?? (isOpus ? 'Opus 48kHz' : isAac ? 'AAC' : stream.contentType),
    bitrateKbps: stream.bitrateKbps ?? (isOpus ? 160 : isAac ? 128 : null),
    sampleRate: stream.sampleRate ?? (isOpus ? 48000 : 44100),
    itag: stream.itag ?? null,
    loudnessDb: stream.loudnessDb ?? null,
    contentLength: stream.contentLength ?? null,
  };
}

function setAudioMetaHeaders(reply: FastifyReply, meta: AudioStreamMeta, acceptRanges = true): void {
  reply.header('Accept-Ranges', acceptRanges ? 'bytes' : 'none');
  if (meta.codec) {
    reply.header('X-Audio-Codec', meta.codec);
  }
  if (meta.bitrateKbps !== null && Number.isFinite(meta.bitrateKbps)) {
    reply.header('X-Audio-Bitrate', String(meta.bitrateKbps));
  }
  if (meta.sampleRate !== null && Number.isFinite(meta.sampleRate)) {
    reply.header('X-Audio-Sample-Rate', String(meta.sampleRate));
  }
  if (meta.itag !== null && Number.isFinite(meta.itag)) {
    reply.header('X-Audio-Itag', String(meta.itag));
  }
  if (meta.loudnessDb !== null && Number.isFinite(meta.loudnessDb)) {
    reply.header('X-Audio-Loudness-Db', String(meta.loudnessDb));
  }
}

function isSafeChildPath(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function buildStreamTarget(
  identifier?: string,
  uri?: string,
  source?: string,
): { targetKey: string; diskCacheKey: string; canonicalTarget: string; resolvedSource?: SearchSource } | null {
  const trimmedId = identifier?.trim() || '';
  const trimmedUri = uri?.trim() || '';
  const parsedId = trimmedId ? parseCanonicalTrackId(trimmedId) : null;
  const resolvedSource =
    source && VALID_SOURCES.has(source as SearchSource)
      ? (source as SearchSource)
      : parsedId?.source ?? undefined;

  if (parsedId && parsedId.prefix && parsedId.prefix !== 'local') {
    const diskKeyTarget = trimmedUri && /^https?:\/\//i.test(trimmedUri)
      ? trimmedUri
      : parsedId.canonicalId;
    return {
      targetKey: parsedId.canonicalId,
      diskCacheKey: diskKeyTarget,
      canonicalTarget: parsedId.canonicalId,
      resolvedSource,
    };
  }

  if (trimmedUri && (/^https?:\/\//i.test(trimmedUri) || /^spotify:/i.test(trimmedUri))) {
    return {
      targetKey: trimmedUri,
      diskCacheKey: trimmedUri,
      canonicalTarget: trimmedUri,
      resolvedSource,
    };
  }

  if (trimmedId && /^https?:\/\//i.test(trimmedId)) {
    return {
      targetKey: trimmedId,
      diskCacheKey: trimmedId,
      canonicalTarget: trimmedId,
      resolvedSource,
    };
  }

  return null;
}

function isRetryableNetworkError(err: unknown, clientAborted: boolean): boolean {
  if (clientAborted) return false;
  if (!err || typeof err !== 'object') return false;

  const e = err as { name?: string; code?: string; message?: string; cause?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    return true;
  }
  if (typeof e.code === 'string' && RETRYABLE_NET_CODES.has(e.code)) {
    return true;
  }
  if (e.cause && typeof e.cause === 'object') {
    const c = e.cause as { code?: string; name?: string };
    if (typeof c.code === 'string' && RETRYABLE_NET_CODES.has(c.code)) {
      return true;
    }
    if (c.name === 'TimeoutError' || c.name === 'AbortError') {
      return true;
    }
  }
  const msg = `${e.message ?? ''}`.toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('und_err_socket') ||
    msg.includes('terminated') ||
    msg.includes('other side closed') ||
    msg.includes('fetch failed')
  );
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function findLocalAudioFile(
  localMusicService: LocalMusicService,
  identifier?: string,
  localPath?: string,
): { fullPath: string; loudnessDb: number | null } | null {
  const localCandidate = localPath || identifier || '';
  if (!localCandidate) return null;

  const scanned = localMusicService.findByIdentifier(localCandidate);
  if (scanned) {
    const full = path.resolve(localMusicService.getMusicDir(), scanned.relativePath);
    if (fs.existsSync(full)) {
      return { fullPath: full, loudnessDb: scanned.loudnessDb ?? null };
    }
  } else if (localPath) {
    const directFull = path.isAbsolute(localPath)
      ? localPath
      : path.resolve(localMusicService.getMusicDir(), localPath);
    if (isSafeChildPath(localMusicService.getMusicDir(), directFull) && fs.existsSync(directFull)) {
      return { fullPath: directFull, loudnessDb: null };
    }
  }

  return null;
}

export function registerAudioStreamRoutes(
  app: FastifyInstance,
  deps: {
    localMusicService: LocalMusicService;
    audioSourceService: AudioSourceService;
    mediaCacheService?: MediaCacheService;
  },
): void {
  const hlsAssembler = new HlsAssembler();
  const hlsDiskCacheInFlight = new Set<string>();
  app.addHook('onClose', () => {
    hlsAssembler.dispose();
    hlsDiskCacheInFlight.clear();
  });
  // Background pre-resolution endpoint for instant (<250ms) Next/Skip & hover pre-warming
  app.post<{
    Body: {
      track?: Partial<Track> & { prefer?: string };
      tracks?: Array<Partial<Track> & { prefer?: string }>;
    };
  }>('/api/audio/prefetch', async (req) => {
    const list = req.body?.track
      ? [req.body.track]
      : Array.isArray(req.body?.tracks)
        ? req.body.tracks.slice(0, 4)
        : [];
    let queued = 0;

    for (const item of list) {
      if (item.localPath || item.source === 'local') continue;
      const target = buildStreamTarget(item.identifier, item.uri ?? undefined, item.source);
      if (!target) continue;
      const prefer = normalizePrefer(item.prefer);
      const trackObj = {
        identifier: item.identifier || target.canonicalTarget,
        uri: item.uri ?? null,
        source: target.resolvedSource ?? ('youtube' as SearchSource),
        title: item.title ?? '',
        author: item.author ?? '',
        durationMs: item.durationMs ?? 0,
        isrc: item.isrc ?? null,
      };
      deps.audioSourceService.preResolve(trackObj, prefer);

      // For the immediate next queued track, also warm the RAM/disk cache in the background
      // when foregrounded so skipping starts in <1ms; skip eager burst downloads while unfocused/gaming.
      if (queued === 0 && deps.mediaCacheService && !deps.mediaCacheService.isBackgroundThrottled()) {
        const diskKey = `${target.diskCacheKey}::${prefer}`;
        if (
          !deps.mediaCacheService.getHotAudioBuffer(diskKey) &&
          !deps.mediaCacheService.getAudioEntry(diskKey)
        ) {
          const mediaCache = deps.mediaCacheService;
          void deps.audioSourceService
            .resolveStream(trackObj, { preferFormat: prefer })
            .then((resolved) => {
              if (!resolved.isHls && !resolved.cappedAt1MiB) {
                mediaCache.cacheAudioInBackground(diskKey, resolved, {
                  identifier: trackObj.identifier,
                  title: trackObj.title,
                  author: trackObj.author,
                  artworkUrl: item.artworkUrl ?? null,
                  durationMs: trackObj.durationMs > 0 ? trackObj.durationMs : undefined,
                  uri: trackObj.uri ?? target.canonicalTarget,
                  source: trackObj.source,
                });
              }
            })
            .catch(() => undefined);
        }
      }
      queued += 1;
    }

    return { queued };
  });

  // Audio metadata endpoint for codec/bitrate/sampleRate/loudness inspection
  app.get<{
    Querystring: {
      identifier?: string;
      uri?: string;
      localPath?: string;
      prefer?: string;
      refresh?: string;
      token?: string;
      title?: string;
      author?: string;
      durationMs?: string;
      isrc?: string;
      source?: string;
    };
  }>('/api/audio/meta', async (req): Promise<AudioStreamMeta> => {
    const {
      identifier,
      uri,
      localPath,
      prefer: rawPrefer,
      refresh: rawRefresh,
      title,
      author,
      durationMs,
      isrc,
      source,
    } = req.query ?? {};

    const localHit = findLocalAudioFile(deps.localMusicService, identifier, localPath);
    if (localHit) {
      const stat = fs.statSync(localHit.fullPath);
      return inferLocalAudioMeta(localHit.fullPath, stat.size, localHit.loudnessDb);
    }

    const target = buildStreamTarget(identifier, uri, source);
    if (!target) {
      throw badRequest(
        'Provide a valid localPath, uri, or track identifier.',
        'INVALID_STREAM_TARGET',
      );
    }

    const prefer = normalizePrefer(rawPrefer);
    const forceRefresh = isRefreshRequested(rawRefresh);
    const diskCacheKey = `${target.diskCacheKey}::${prefer}`;

    if (forceRefresh) {
      deps.audioSourceService.evictStream(target.canonicalTarget, prefer);
      hlsAssembler.evict(diskCacheKey);
    } else if (deps.mediaCacheService) {
      const hotHit = deps.mediaCacheService.getHotAudioBuffer(diskCacheKey);
      if (hotHit) {
        return {
          codec: hotHit.meta.codec,
          bitrateKbps: hotHit.meta.bitrateKbps,
          sampleRate: hotHit.meta.sampleRate,
          itag: hotHit.meta.itag,
          loudnessDb: hotHit.meta.loudnessDb,
          contentLength: hotHit.buffer.byteLength,
        };
      }
      const diskHit = deps.mediaCacheService.getAudioEntry(diskCacheKey);
      if (diskHit) {
        return {
          codec: diskHit.meta.codec,
          bitrateKbps: diskHit.meta.bitrateKbps,
          sampleRate: diskHit.meta.sampleRate,
          itag: diskHit.meta.itag,
          loudnessDb: diskHit.meta.loudnessDb,
          contentLength: diskHit.meta.sizeBytes,
        };
      }
    }

    const parsedDuration = durationMs ? Number.parseInt(durationMs, 10) : NaN;
    let resolved: ResolvedAudioStream;
    try {
      resolved = await deps.audioSourceService.resolveStream(
        {
          identifier: target.canonicalTarget,
          uri: uri ?? null,
          source: target.resolvedSource ?? 'youtube',
          title: title ?? '',
          author: author ?? '',
          durationMs: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0,
          isrc: isrc ?? null,
        },
        {
          preferFormat: prefer,
          bypassCache: forceRefresh,
          forceRefreshVisitorData: forceRefresh,
        },
      );
    } catch (err) {
      log.warn(`Failed resolving audio metadata for ${target.canonicalTarget}:`, err);
      throw serviceUnavailable(
        'Could not resolve audio stream metadata.',
        'AUDIO_STREAM_RESOLVE_FAILED',
      );
    }

    return inferMetaFromResolvedStream(resolved);
  });

  app.get<{
    Querystring: {
      identifier?: string;
      uri?: string;
      localPath?: string;
      token?: string;
      refresh?: string;
      prefer?: string;
      attempt?: string;
      title?: string;
      author?: string;
      artworkUrl?: string;
      durationMs?: string;
      isrc?: string;
      source?: string;
    };
  }>('/api/audio/stream', async (req, reply) => {
    const {
      identifier,
      uri,
      localPath,
      refresh: rawRefresh,
      prefer: rawPrefer,
      attempt: rawAttempt,
      title: hintTitle,
      author: hintAuthor,
      artworkUrl: hintArtworkUrl,
      durationMs: hintDurationMs,
      isrc: hintIsrc,
      source: hintSource,
    } = req.query ?? {};

    // 1. Direct local audio file streaming with HTTP 206 Range support (< 5ms, zero transcoding)
    const localHit = findLocalAudioFile(deps.localMusicService, identifier, localPath);
    if (localHit) {
      const stat = fs.statSync(localHit.fullPath);
      const total = stat.size;
      const contentType = getMimeType(localHit.fullPath);
      const localMeta = inferLocalAudioMeta(localHit.fullPath, total, localHit.loudnessDb);
      const rangeHeader = req.headers.range;

      setAudioMetaHeaders(reply, localMeta);
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'private, max-age=3600');

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          reply.code(416).header('Content-Range', `bytes */${total}`).send();
          return reply;
        }
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (start >= total || start > end || start < 0) {
          reply.code(416).header('Content-Range', `bytes */${total}`).send();
          return reply;
        }
        const chunkSize = end - start + 1;
        reply
          .code(206)
          .header('Content-Range', `bytes ${start}-${end}/${total}`)
          .header('Content-Length', String(chunkSize));
        return reply.send(fs.createReadStream(localHit.fullPath, { start, end }));
      }

      reply.code(200).header('Content-Length', String(total));
      return reply.send(fs.createReadStream(localHit.fullPath));
    }

    // 2. Remote track/URL resolution via AudioSourceService (yt:, sc:, sp:, or direct URL)
    const target = buildStreamTarget(identifier, uri, hintSource);
    if (!target) {
      throw badRequest(
        'Provide a valid localPath, uri, or track identifier to stream.',
        'INVALID_STREAM_TARGET',
      );
    }

    const prefer = normalizePrefer(rawPrefer);
    const forceRefresh = isRefreshRequested(rawRefresh);
    const clientAttempt = rawAttempt ? Number.parseInt(rawAttempt, 10) : 0;
    const diskCacheKey = `${target.diskCacheKey}::${prefer}`;

    if (forceRefresh) {
      deps.audioSourceService.evictStream(target.canonicalTarget, prefer);
      hlsAssembler.evict(diskCacheKey);
    } else if (deps.mediaCacheService) {
      // 1a. Sub-millisecond RAM hot-buffer hit for zero-lag seeking
      const hotHit = deps.mediaCacheService.getHotAudioBuffer(diskCacheKey);
      if (hotHit) {
        const total = hotHit.buffer.byteLength;
        const rangeHeader = req.headers.range;
        const hotMeta: AudioStreamMeta = {
          codec: hotHit.meta.codec,
          bitrateKbps: hotHit.meta.bitrateKbps,
          sampleRate: hotHit.meta.sampleRate,
          itag: hotHit.meta.itag,
          loudnessDb: hotHit.meta.loudnessDb,
          contentLength: total,
        };

        setAudioMetaHeaders(reply, hotMeta);
        reply.header('Content-Type', hotHit.meta.contentType || 'audio/webm');
        reply.header('Cache-Control', 'private, max-age=3600');
        reply.header('X-Cache', 'HIT');
        reply.header('X-Cache-Tier', 'RAM');

        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
          if (!match) {
            reply.code(416).header('Content-Range', `bytes */${total}`).send();
            return reply;
          }
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          if (start >= total || start > end || start < 0) {
            reply.code(416).header('Content-Range', `bytes */${total}`).send();
            return reply;
          }
          const chunkSize = end - start + 1;
          reply
            .code(206)
            .header('Content-Range', `bytes ${start}-${end}/${total}`)
            .header('Content-Length', String(chunkSize));
          return reply.send(hotHit.buffer.subarray(start, end + 1));
        }

        reply.code(200).header('Content-Length', String(total));
        return reply.send(hotHit.buffer);
      }

      // 1b. Local SSD disk cache hit
      const diskHit = deps.mediaCacheService.getAudioEntry(diskCacheKey);
      if (diskHit) {
        try {
          const stat = fs.statSync(diskHit.filePath);
          const total = stat.size;
          const rangeHeader = req.headers.range;
          const diskMeta: AudioStreamMeta = {
            codec: diskHit.meta.codec,
            bitrateKbps: diskHit.meta.bitrateKbps,
            sampleRate: diskHit.meta.sampleRate,
            itag: diskHit.meta.itag,
            loudnessDb: diskHit.meta.loudnessDb,
            contentLength: total,
          };

          setAudioMetaHeaders(reply, diskMeta);
          reply.header('Content-Type', diskHit.meta.contentType || 'audio/webm');
          reply.header('Cache-Control', 'private, max-age=3600');
          reply.header('X-Cache', 'HIT');
          reply.header('X-Cache-Tier', 'DISK');

          if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
            if (!match) {
              reply.code(416).header('Content-Range', `bytes */${total}`).send();
              return reply;
            }
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
            if (start >= total || start > end || start < 0) {
              reply.code(416).header('Content-Range', `bytes */${total}`).send();
              return reply;
            }
            const chunkSize = end - start + 1;
            reply
              .code(206)
              .header('Content-Range', `bytes ${start}-${end}/${total}`)
              .header('Content-Length', String(chunkSize));
            return reply.send(fs.createReadStream(diskHit.filePath, { start, end }));
          }

          reply.code(200).header('Content-Length', String(total));
          return reply.send(fs.createReadStream(diskHit.filePath));
        } catch (err) {
          log.warn('Failed serving disk cache hit, falling back to remote stream:', err);
        }
      }
    }

    // Per-request AbortController linked to client disconnect
    const requestAbort = new AbortController();
    const abortOnDisconnect = () => {
      if (!requestAbort.signal.aborted) {
        requestAbort.abort(new Error('Client disconnected'));
      }
    };
    req.raw.on('aborted', abortOnDisconnect);
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) {
        abortOnDisconnect();
      }
    });

    const parsedDuration = hintDurationMs ? Number.parseInt(hintDurationMs, 10) : NaN;
    const trackTarget = {
      identifier: target.canonicalTarget,
      uri: uri ?? null,
      source: target.resolvedSource ?? ('youtube' as SearchSource),
      title: hintTitle ?? '',
      author: hintAuthor ?? '',
      durationMs: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0,
      isrc: hintIsrc ?? null,
    };

    let resolved: ResolvedAudioStream;
    try {
      resolved = await deps.audioSourceService.resolveStream(
        trackTarget,
        {
          preferFormat: prefer,
          bypassCache: forceRefresh,
          forceRefreshVisitorData: forceRefresh,
        },
        requestAbort.signal,
      );
    } catch (err) {
      log.warn(`Failed to resolve audio stream for ${target.canonicalTarget}:`, err);
      throw serviceUnavailable(
        'Could not resolve direct audio stream.',
        'AUDIO_STREAM_RESOLVE_FAILED',
      );
    }

    // 2a. HLS audio playlists (e.g. SoundCloud fMP4 AAC / MP3 HLS) -> assemble byte-addressable
    // asset so Chromium <audio> receives Accept-Ranges: bytes, exact Content-Length, and HTTP 206
    // Partial Content (preventing FFmpeg mov demuxer from truncating playback after segment 0 / ~10s).
    if (resolved.isHls) {
      let asset: HlsAssembledAsset | null = null;
      let fellBackToNonHls = false;

      for (let hlsAttempt = 0; hlsAttempt < 2; hlsAttempt += 1) {
        try {
          asset = await hlsAssembler.getOrAssemble(diskCacheKey, resolved.url, {
            userAgent: resolved.userAgent || DEFAULT_UA,
            contentType: resolved.contentType || 'audio/mp4',
            signal: requestAbort.signal,
            forceRefresh: forceRefresh || hlsAttempt > 0,
          });
          break;
        } catch (err) {
          if (requestAbort.signal.aborted) {
            throw err;
          }
          const httpStatus = err instanceof HlsUpstreamError ? err.httpStatus : null;
          if ((httpStatus === 403 || httpStatus === 410) && hlsAttempt === 0) {
            log.warn('Upstream HLS returned retryable HTTP status, re-resolving stream', {
              stage: 'bridge',
              httpStatus,
              target: target.canonicalTarget,
            });
            hlsAssembler.evict(diskCacheKey);
            resolved = await deps.audioSourceService.handleStreamHttpFailure(
              trackTarget,
              httpStatus,
              { preferFormat: prefer },
              requestAbort.signal,
            );
            if (!resolved.isHls) {
              fellBackToNonHls = true;
              break;
            }
            continue;
          }
          throw notFound(
            err instanceof Error ? err.message : 'Failed to assemble upstream HLS audio stream',
            'UPSTREAM_STREAM_ERROR',
          );
        }
      }

      if (!fellBackToNonHls && asset) {
        const total = asset.totalBytes;
        const meta = inferMetaFromResolvedStream({
          ...resolved,
          contentLength: total,
        });

        // Persist assembled in-memory HLS track to disk cache once for instant <2ms replay & offline playback
        if (
          deps.mediaCacheService &&
          !forceRefresh &&
          asset.storage === 'memory' &&
          !hlsDiskCacheInFlight.has(diskCacheKey)
        ) {
          hlsDiskCacheInFlight.add(diskCacheKey);
          const bufferCopy = asset.buffer;
          void deps.mediaCacheService
            .putAudioBuffer(diskCacheKey, bufferCopy, {
              contentType: asset.contentType,
              codec: meta.codec,
              bitrateKbps: meta.bitrateKbps,
              sampleRate: meta.sampleRate,
              itag: meta.itag,
              loudnessDb: meta.loudnessDb,
              track: {
                identifier: identifier || target.canonicalTarget,
                title: hintTitle,
                author: hintAuthor,
                artworkUrl: hintArtworkUrl,
                durationMs:
                  Number.isFinite(parsedDuration) && parsedDuration > 0
                    ? parsedDuration
                    : undefined,
                uri: uri ?? target.canonicalTarget,
                source: target.resolvedSource,
              },
            })
            .catch((cacheErr) => {
              log.debug('Background HLS disk cache write skipped:', cacheErr);
            })
            .finally(() => {
              hlsDiskCacheInFlight.delete(diskCacheKey);
            });
        }

        setAudioMetaHeaders(reply, meta, true);
        reply.header('Content-Type', asset.contentType || 'audio/mp4');
        reply.header('Cache-Control', 'private, max-age=3600');

        const hlsRangeHeader = req.headers.range;
        if (hlsRangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(hlsRangeHeader.trim());
          if (!match) {
            reply.code(416).header('Content-Range', `bytes */${total}`).send();
            return reply;
          }
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            start >= total ||
            start > end
          ) {
            reply.code(416).header('Content-Range', `bytes */${total}`).send();
            return reply;
          }
          const chunkSize = end - start + 1;
          reply
            .code(206)
            .header('Content-Range', `bytes ${start}-${end}/${total}`)
            .header('Content-Length', String(chunkSize));
          if (asset.storage === 'memory') {
            return reply.send(asset.buffer.subarray(start, end + 1));
          }
          return reply.send(fs.createReadStream(asset.filePath, { start, end }));
        }

        reply.code(200).header('Content-Length', String(total));
        if (asset.storage === 'memory') {
          return reply.send(asset.buffer);
        }
        return reply.send(fs.createReadStream(asset.filePath));
      }
    }

    if (deps.mediaCacheService && !forceRefresh && !resolved.cappedAt1MiB) {
      deps.mediaCacheService.cacheAudioInBackground(diskCacheKey, resolved, {
        identifier: identifier || target.canonicalTarget,
        title: hintTitle,
        author: hintAuthor,
        artworkUrl: hintArtworkUrl,
        durationMs: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : undefined,
        uri: uri ?? target.canonicalTarget,
        source: target.resolvedSource,
      });
    }

    const fetchBoundedChunk = async (reqStart: number, reqEnd?: number): Promise<Response> => {
      const rangeValue = buildBoundedRange(
        reqStart,
        reqEnd,
        resolved.contentLength,
        getChunkBytesForStream(resolved),
      );
      let lastRes: Response | null = null;
      let lastErr: unknown = null;

      for (let retry = 0; retry <= RETRY_BACKOFF_MS.length; retry += 1) {
        if (requestAbort.signal.aborted) {
          throw requestAbort.signal.reason ?? new Error('Client disconnected');
        }

        const currentRange = buildBoundedRange(
          reqStart,
          reqEnd,
          resolved.contentLength,
          getChunkBytesForStream(resolved),
        );
        const chunkSignal = AbortSignal.any([
          requestAbort.signal,
          AbortSignal.timeout(PER_CHUNK_TIMEOUT_MS),
        ]);

        try {
          const res = await fetch(resolved.url, {
            headers: {
              'User-Agent': resolved.userAgent || DEFAULT_UA,
              Range: currentRange,
            },
            signal: chunkSignal,
            dispatcher: upstreamAgent,
          } as RequestInit & { dispatcher: Agent });

          if (!RETRYABLE_HTTP_STATUSES.has(res.status)) {
            const discoveredTotal = parseTotalFromContentRange(res.headers.get('content-range'));
            if (discoveredTotal && !resolved.contentLength) {
              resolved = { ...resolved, contentLength: discoveredTotal };
            }
            return res;
          }

          lastRes = res;
          if (retry >= RETRY_BACKOFF_MS.length) {
            return res;
          }

          await res.body?.cancel().catch(() => undefined);
          log.warn('Upstream chunk returned retryable HTTP status, re-resolving', {
            stage: 'bridge',
            httpStatus: res.status,
            range: currentRange,
            target: target.canonicalTarget,
            attempt: retry + 1,
            clientAttempt,
          });

          const backoffMs = RETRY_BACKOFF_MS[retry];
          await delay(backoffMs, requestAbort.signal);

          // Automatic 403/410 fresh re-resolution: try fresh primary client (VISIONOS) first,
          // escalating to yt-dlp.exe only on the final attempt to avoid multi-second seek stalls.
          const isFinalAttempt = retry === RETRY_BACKOFF_MS.length - 1;
          resolved = await deps.audioSourceService.handleStreamHttpFailure(
            trackTarget,
            res.status,
            {
              preferFormat: prefer,
              forceYtDlp: isFinalAttempt && resolved.sourceProvider !== 'direct',
            },
            requestAbort.signal,
          );
          continue;
        } catch (err) {
          if (requestAbort.signal.aborted) {
            throw err;
          }
          lastErr = err;
          if (!isRetryableNetworkError(err, requestAbort.signal.aborted) || retry >= RETRY_BACKOFF_MS.length) {
            log.warn('Upstream chunk fetch failed', {
              stage: 'bridge',
              httpStatus: null,
              range: currentRange,
              target: target.canonicalTarget,
              attempt: retry + 1,
              clientAttempt,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
          log.warn('Upstream chunk network error, retrying', {
            stage: 'bridge',
            httpStatus: null,
            range: currentRange,
            target: target.canonicalTarget,
            attempt: retry + 1,
            clientAttempt,
            error: err instanceof Error ? err.message : String(err),
          });
        }

        const backoffMs = RETRY_BACKOFF_MS[retry];
        await delay(backoffMs, requestAbort.signal);

        deps.audioSourceService.evictStream(target.canonicalTarget, prefer);
        const isFinalAttempt = retry === RETRY_BACKOFF_MS.length - 1;
        resolved = await deps.audioSourceService.resolveStream(
          trackTarget,
          {
            preferFormat: prefer,
            bypassCache: true,
            forceRefreshVisitorData: true,
            forceYtDlp: isFinalAttempt && resolved.sourceProvider !== 'direct',
          },
          requestAbort.signal,
        );
      }

      if (lastRes) return lastRes;
      throw lastErr ?? new Error(`Failed to fetch bounded chunk ${rangeValue}`);
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        if (resolved.contentLength) {
          reply.code(416).header('Content-Range', `bytes */${resolved.contentLength}`);
        } else {
          reply.code(416);
        }
        return reply.send();
      }

      const reqStart = Number(match[1]);
      const reqEnd = match[2] ? Number(match[2]) : undefined;
      if (
        !Number.isSafeInteger(reqStart) ||
        reqStart < 0 ||
        (reqEnd !== undefined && (!Number.isSafeInteger(reqEnd) || reqEnd < reqStart)) ||
        (resolved.contentLength !== undefined && reqStart >= resolved.contentLength)
      ) {
        if (resolved.contentLength) {
          reply.code(416).header('Content-Range', `bytes */${resolved.contentLength}`);
        } else {
          reply.code(416);
        }
        return reply.send();
      }

      const upstream = await fetchBoundedChunk(reqStart, reqEnd);
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel().catch(() => undefined);
        log.warn('Unrecoverable ranged upstream audio stream failure', {
          stage: 'bridge',
          httpStatus: upstream.status,
          range: rangeHeader,
          target: target.canonicalTarget,
          attempt: clientAttempt,
        });
        throw notFound(
          `Upstream audio stream returned HTTP ${upstream.status}`,
          'UPSTREAM_STREAM_ERROR',
        );
      }

      const contentType =
        upstream.headers.get('content-type') || resolved.contentType || 'audio/webm';
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      const meta = inferMetaFromResolvedStream(resolved);

      reply.code(upstream.status);
      reply.header('Content-Type', contentType);
      setAudioMetaHeaders(reply, meta);
      if (contentLength) reply.header('Content-Length', contentLength);
      if (contentRange) reply.header('Content-Range', contentRange);

      if (!upstream.body) {
        return reply.send();
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as WebReadableStream);
      return reply.send(nodeStream);
    }

    // No Range header from client: fetch bounded 512KB chunks sequentially and return 200 OK
    const firstChunk = await fetchBoundedChunk(0);
    if (!firstChunk.ok && firstChunk.status !== 206) {
      await firstChunk.body?.cancel().catch(() => undefined);
      log.warn('Unrecoverable initial chunk upstream failure', {
        stage: 'bridge',
        httpStatus: firstChunk.status,
        range: buildBoundedRange(0, undefined, resolved.contentLength),
        target: target.canonicalTarget,
        attempt: clientAttempt,
      });
      throw notFound(
        `Upstream audio stream returned HTTP ${firstChunk.status}`,
        'UPSTREAM_STREAM_ERROR',
      );
    }

    const contentType =
      firstChunk.headers.get('content-type') || resolved.contentType || 'audio/webm';
    const total =
      parseTotalFromContentRange(firstChunk.headers.get('content-range')) ??
      resolved.contentLength ??
      (() => {
        const cl = firstChunk.headers.get('content-length');
        const parsed = cl ? Number.parseInt(cl, 10) : NaN;
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
      })();

    const meta = inferMetaFromResolvedStream({
      ...resolved,
      ...(total !== undefined ? { contentLength: total } : {}),
    });

    reply.code(200);
    reply.header('Content-Type', contentType);
    setAudioMetaHeaders(reply, meta);
    if (total !== undefined) {
      reply.header('Content-Length', String(total));
    }

    if (!firstChunk.body) {
      return reply.send();
    }

    const canonicalTarget = target.canonicalTarget;
    async function* streamBoundedChunks(): AsyncGenerator<Buffer, void, unknown> {
      let offset = 0;

      const drainResponse = async function* (
        res: Response,
      ): AsyncGenerator<Buffer, number, unknown> {
        let bytesRead = 0;
        if (!res.body) return bytesRead;
        const reader = (res.body as unknown as WebReadableStream<Uint8Array>).getReader();
        try {
          while (true) {
            if (requestAbort.signal.aborted) break;
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesRead += value.byteLength;
              offset += value.byteLength;
              yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            }
          }
        } finally {
          reader.releaseLock();
        }
        return bytesRead;
      };

      try {
        yield* drainResponse(firstChunk);
      } catch (err) {
        if (requestAbort.signal.aborted) return;
        log.warn('Mid-chunk read error on initial chunk, attempting recovery', {
          stage: 'bridge',
          httpStatus: firstChunk.status,
          range: `bytes=${offset}-`,
          target: canonicalTarget,
          attempt: clientAttempt,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (total === undefined) return;

      while (offset < total && !requestAbort.signal.aborted) {
        let recovered = false;
        let lastHttpStatus: number | null = null;
        let lastRange = buildBoundedRange(offset, undefined, total);

        for (let chunkRetry = 0; chunkRetry <= RETRY_BACKOFF_MS.length; chunkRetry += 1) {
          if (requestAbort.signal.aborted) return;
          lastRange = buildBoundedRange(offset, undefined, total);

          try {
            const nextChunk = await fetchBoundedChunk(offset);
            lastHttpStatus = nextChunk.status;

            if ((!nextChunk.ok && nextChunk.status !== 206) || !nextChunk.body) {
              await nextChunk.body?.cancel().catch(() => undefined);
              if (chunkRetry < RETRY_BACKOFF_MS.length) {
                await delay(RETRY_BACKOFF_MS[chunkRetry], requestAbort.signal);
                continue;
              }
              break;
            }

            const startOffset = offset;
            yield* drainResponse(nextChunk);
            if (offset > startOffset) {
              recovered = true;
              break;
            }
            break;
          } catch (err) {
            if (requestAbort.signal.aborted) return;
            if (chunkRetry < RETRY_BACKOFF_MS.length) {
              log.warn('Mid-stream chunk error, retrying from current offset', {
                stage: 'bridge',
                httpStatus: lastHttpStatus,
                range: lastRange,
                target: canonicalTarget,
                attempt: chunkRetry + 1,
                error: err instanceof Error ? err.message : String(err),
              });
              await delay(RETRY_BACKOFF_MS[chunkRetry], requestAbort.signal).catch(() => undefined);
              continue;
            }
            log.warn('Unrecoverable mid-stream chunk failure', {
              stage: 'bridge',
              httpStatus: lastHttpStatus,
              range: lastRange,
              target: canonicalTarget,
              attempt: chunkRetry + 1,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (!recovered) {
          log.warn('Stopping 200 OK bounded chunk stream after unrecoverable chunk failure', {
            stage: 'bridge',
            httpStatus: lastHttpStatus,
            range: lastRange,
            target: canonicalTarget,
            attempt: RETRY_BACKOFF_MS.length + 1,
          });
          break;
        }
      }
    }

    return reply.send(Readable.from(streamBoundedChunks()));
  });
}

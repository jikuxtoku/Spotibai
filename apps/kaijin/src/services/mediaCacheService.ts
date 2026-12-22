import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CacheMaxSizeGb,
  CachedTrackEntry,
  MediaCacheStats,
  SearchSource,
  Track,
} from '@kaijin-re-zero/shared';
import type { CacheRepository } from '../db/repositories/cacheRepo.js';
import type { SettingsRepository } from '../db/repositories/settingsRepo.js';
import { createLogger } from '../utils/logger.js';
import type { ResolvedAudioStream } from '../audio/types.js';
import type { LocalMusicService } from './localMusicService.js';

const log = createLogger('service:media-cache');

const GIB = 1024 * 1024 * 1024;
const MAX_CONCURRENT_DOWNLOADS = 2;
const DOWNLOAD_CHUNK_BYTES = 1024 * 1024; // 1 MB chunks for fast parallel caching
const PARALLEL_DOWNLOAD_CONCURRENCY = 4;
const PARALLEL_MAX_TOTAL_BYTES = 48 * 1024 * 1024; // Parallelize tracks up to 48 MB (~40 min at 160 kbps)
const HOT_BUFFER_MAX_ENTRIES = 3;
const HOT_BUFFER_MAX_BYTES = 32 * 1024 * 1024; // 32 MB RAM LRU for <1ms seeks
const HOT_BUFFER_SINGLE_TRACK_MAX_BYTES = 24 * 1024 * 1024;
const SETTING_KEY_MAX_GB = 'media_cache_max_gb';

export interface CachedAudioMetadata {
  cacheKey: string;
  hash: string;
  ext: string;
  contentType: string;
  codec: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  itag: number | null;
  loudnessDb: number | null;
  sizeBytes: number;
  cachedAt: string;
  lastAccessedAt: number;
  track: {
    identifier: string;
    title: string;
    author: string;
    durationMs: number;
    uri: string | null;
    artworkUrl: string | null;
    source: SearchSource;
  };
}

export interface CachedAudioHit {
  filePath: string;
  meta: CachedAudioMetadata;
}

export interface CacheTrackHint {
  identifier?: string;
  title?: string;
  author?: string;
  durationMs?: number;
  uri?: string | null;
  artworkUrl?: string | null;
  source?: SearchSource;
}

function extFromContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes('mp4') || lower.includes('aac') || lower.includes('m4a')) return '.m4a';
  if (lower.includes('ogg')) return '.ogg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('flac')) return '.flac';
  if (lower.includes('wav')) return '.wav';
  return '.webm';
}

function hashKey(cacheKey: string): string {
  return crypto.createHash('sha1').update(cacheKey).digest('hex');
}

function parseMaxSizeGb(raw: string | null): CacheMaxSizeGb {
  if (raw === 'unlimited' || raw === 'null' || raw === '0') return null;
  if (raw === '1') return 1;
  if (raw === '10') return 10;
  return 3;
}

function gbToBytes(gb: CacheMaxSizeGb): number | null {
  if (gb === null) return null;
  return gb * GIB;
}

interface DiskCacheEntry {
  kind: 'audio' | 'artwork' | 'lyrics';
  dataPath: string;
  metaPath: string | null;
  sizeBytes: number;
  lastAccessedAt: number;
}

export interface HotAudioBufferHit {
  buffer: Buffer;
  meta: CachedAudioMetadata;
}

export class MediaCacheService {
  private readonly audioDir: string;
  private readonly artworkDir: string;
  private readonly lyricsDir: string;
  private readonly inFlightDownloads = new Set<string>();
  private readonly hotBuffers = new Map<
    string,
    { buffer: Buffer; meta: CachedAudioMetadata; lastAccessAt: number }
  >();
  private activeDownloads = 0;
  private backgroundThrottled = false;
  private maxSizeGb: CacheMaxSizeGb;
  private customMaxBytesOverride: number | null = null;
  private evictInFlight = false;

  setBackgroundThrottle(throttled: boolean): void {
    this.backgroundThrottled = Boolean(throttled);
  }

  isBackgroundThrottled(): boolean {
    return this.backgroundThrottled;
  }

  constructor(
    private readonly cacheDir: string,
    private readonly settingsRepo?: SettingsRepository,
  ) {
    this.audioDir = path.join(this.cacheDir, 'audio');
    this.artworkDir = path.join(this.cacheDir, 'artwork');
    this.lyricsDir = path.join(this.cacheDir, 'lyrics');
    this.maxSizeGb = parseMaxSizeGb(settingsRepo?.getAppSetting(SETTING_KEY_MAX_GB) ?? null);
    this.ensureDirsSync();
  }

  private ensureDirsSync(): void {
    try {
      fs.mkdirSync(this.audioDir, { recursive: true });
      fs.mkdirSync(this.artworkDir, { recursive: true });
      fs.mkdirSync(this.lyricsDir, { recursive: true });
    } catch {
      // Non-fatal
    }
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  getMaxSizeGb(): CacheMaxSizeGb {
    return this.maxSizeGb;
  }

  getMaxSizeBytes(): number | null {
    if (this.customMaxBytesOverride !== null) {
      return this.customMaxBytesOverride > 0 ? this.customMaxBytesOverride : null;
    }
    return gbToBytes(this.maxSizeGb);
  }

  /**
   * Used by unit tests to set a small byte cap (e.g. 500 KB) for fast LRU eviction testing.
   */
  setMaxSizeBytesForTest(maxBytes: number | null): void {
    this.customMaxBytesOverride = maxBytes === null ? 0 : Math.max(0, Math.round(maxBytes));
  }

  async setMaxSizeGb(gb: CacheMaxSizeGb): Promise<void> {
    this.customMaxBytesOverride = null;
    this.maxSizeGb = gb;
    this.settingsRepo?.setAppSetting(SETTING_KEY_MAX_GB, gb === null ? 'unlimited' : String(gb));
    await this.evictIfNeeded();
  }

  /**
   * Synchronously looks up a hot in-memory audio buffer for sub-millisecond HTTP 206 seeking.
   */
  getHotAudioBuffer(cacheKey: string): HotAudioBufferHit | null {
    const entry = this.hotBuffers.get(cacheKey);
    if (!entry) return null;
    entry.lastAccessAt = Date.now();
    return { buffer: entry.buffer, meta: entry.meta };
  }

  private storeHotBuffer(cacheKey: string, buffer: Buffer, meta: CachedAudioMetadata): void {
    if (buffer.byteLength <= 0 || buffer.byteLength > HOT_BUFFER_SINGLE_TRACK_MAX_BYTES) {
      return;
    }
    this.hotBuffers.set(cacheKey, {
      buffer,
      meta,
      lastAccessAt: Date.now(),
    });

    const entries = Array.from(this.hotBuffers.entries()).sort(
      (a, b) => a[1].lastAccessAt - b[1].lastAccessAt,
    );
    let totalBytes = entries.reduce((sum, [, item]) => sum + item.buffer.byteLength, 0);
    while (
      entries.length > 1 &&
      (entries.length > HOT_BUFFER_MAX_ENTRIES || totalBytes > HOT_BUFFER_MAX_BYTES)
    ) {
      const oldest = entries.shift()!;
      if (oldest[0] === cacheKey) continue;
      this.hotBuffers.delete(oldest[0]);
      totalBytes -= oldest[1].buffer.byteLength;
    }
  }

  /**
   * Synchronously looks up a complete cached audio entry on disk and touches its LRU timestamp.
   */
  getAudioEntry(cacheKey: string): CachedAudioHit | null {
    const hash = hashKey(cacheKey);
    const metaPath = path.join(this.audioDir, `${hash}.meta.json`);
    if (!fs.existsSync(metaPath)) return null;

    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      const meta = JSON.parse(raw) as CachedAudioMetadata;
      if (!meta || typeof meta.ext !== 'string') return null;

      const filePath = path.join(this.audioDir, `${hash}${meta.ext}`);
      if (!fs.existsSync(filePath)) return null;

      const stat = fs.statSync(filePath);
      if (stat.size <= 0 || (meta.sizeBytes > 0 && stat.size !== meta.sizeBytes)) {
        return null;
      }

      const now = Date.now();
      meta.lastAccessedAt = now;
      // Touch file mtime asynchronously (non-blocking, zero risk of truncating .meta.json during concurrent Range reads)
      const nowDate = new Date(now);
      void fs.promises.utimes(filePath, nowDate, nowDate).catch(() => undefined);

      return { filePath, meta };
    } catch {
      return null;
    }
  }

  /**
   * Writes a complete audio buffer directly to the disk cache (atomic .part -> final rename)
   * and enforces the configured LRU size budget.
   */
  async putAudioBuffer(
    cacheKey: string,
    data: Buffer,
    metaInput: {
      contentType: string;
      codec?: string | null;
      bitrateKbps?: number | null;
      sampleRate?: number | null;
      itag?: number | null;
      loudnessDb?: number | null;
      track?: CacheTrackHint;
      lastAccessedAt?: number;
    },
  ): Promise<CachedAudioHit> {
    this.ensureDirsSync();
    const hash = hashKey(cacheKey);
    const ext = extFromContentType(metaInput.contentType || 'audio/webm');
    const finalPath = path.join(this.audioDir, `${hash}${ext}`);
    const partPath = path.join(this.audioDir, `${hash}${ext}.part`);
    const metaPath = path.join(this.audioDir, `${hash}.meta.json`);

    await fs.promises.writeFile(partPath, data);
    await fs.promises.rename(partPath, finalPath);

    const now = metaInput.lastAccessedAt ?? Date.now();
    const meta: CachedAudioMetadata = {
      cacheKey,
      hash,
      ext,
      contentType: metaInput.contentType || 'audio/webm',
      codec: metaInput.codec ?? null,
      bitrateKbps: metaInput.bitrateKbps ?? null,
      sampleRate: metaInput.sampleRate ?? null,
      itag: metaInput.itag ?? null,
      loudnessDb: metaInput.loudnessDb ?? null,
      sizeBytes: data.byteLength,
      cachedAt: new Date(now).toISOString(),
      lastAccessedAt: now,
      track: {
        identifier: metaInput.track?.identifier || hash,
        title: metaInput.track?.title || 'Cached Track',
        author: metaInput.track?.author || 'Unknown Artist',
        durationMs: metaInput.track?.durationMs ?? 0,
        uri: metaInput.track?.uri ?? null,
        artworkUrl: metaInput.track?.artworkUrl ?? null,
        source: metaInput.track?.source ?? 'youtube',
      },
    };

    await fs.promises.writeFile(metaPath, JSON.stringify(meta), 'utf8');
    const tsDate = new Date(now);
    await fs.promises.utimes(finalPath, tsDate, tsDate).catch(() => undefined);

    this.storeHotBuffer(cacheKey, data, meta);
    await this.evictIfNeeded();
    return { filePath: finalPath, meta };
  }

  /**
   * Deduplicated, non-blocking background downloader that caches a remote track
   * sequentially in 512 KB bounded chunks to a `.part` file and atomically commits
   * it only after byte-exact completion.
   */
  cacheAudioInBackground(
    cacheKey: string,
    resolved: Pick<
      ResolvedAudioStream,
      | 'url'
      | 'userAgent'
      | 'contentType'
      | 'contentLength'
      | 'codec'
      | 'bitrateKbps'
      | 'sampleRate'
      | 'itag'
      | 'loudnessDb'
      | 'isHls'
      | 'cappedAt1MiB'
    >,
    trackHint: CacheTrackHint,
  ): void {
    if (resolved.isHls || resolved.cappedAt1MiB) return;
    if (this.inFlightDownloads.has(cacheKey)) return;
    const maxConcurrent = this.backgroundThrottled ? 1 : MAX_CONCURRENT_DOWNLOADS;
    if (this.activeDownloads >= maxConcurrent) return;
    if (this.getAudioEntry(cacheKey)) return;

    this.inFlightDownloads.add(cacheKey);
    this.activeDownloads += 1;

    void this.downloadAndCommit(cacheKey, resolved, trackHint)
      .catch((err) => {
        log.debug(`Background audio cache skipped for ${cacheKey}:`, err);
      })
      .finally(() => {
        this.inFlightDownloads.delete(cacheKey);
        this.activeDownloads = Math.max(0, this.activeDownloads - 1);
      });
  }

  private async downloadAndCommit(
    cacheKey: string,
    resolved: Pick<
      ResolvedAudioStream,
      | 'url'
      | 'userAgent'
      | 'contentType'
      | 'contentLength'
      | 'codec'
      | 'bitrateKbps'
      | 'sampleRate'
      | 'itag'
      | 'loudnessDb'
    >,
    trackHint: CacheTrackHint,
  ): Promise<void> {
    this.ensureDirsSync();
    const hash = hashKey(cacheKey);
    const ext = extFromContentType(resolved.contentType || 'audio/webm');
    const finalPath = path.join(this.audioDir, `${hash}${ext}`);
    const partPath = path.join(this.audioDir, `${hash}${ext}.part`);
    const metaPath = path.join(this.audioDir, `${hash}.meta.json`);

    let offset = 0;
    let totalLength = resolved.contentLength;
    let contentType = resolved.contentType || 'audio/webm';
    const userAgent =
      resolved.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

    const fetchExactRange = async (start: number, end: number): Promise<Buffer | null> => {
      const expected = end - start + 1;
      const parts: Buffer[] = [];
      let cursor = start;
      let retries = 0;
      while (cursor <= end) {
        const res = await fetch(resolved.url, {
          headers: {
            'User-Agent': userAgent,
            Range: `bytes=${cursor}-${end}`,
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok && res.status !== 206) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        if (cursor === 0) {
          const ct = res.headers.get('content-type');
          if (ct) contentType = ct.split(';')[0]?.trim() || contentType;
        }
        const cr = res.headers.get('content-range');
        if (cr) {
          const m = /\/(\d+)$/.exec(cr.trim());
          if (m?.[1]) {
            const parsed = Number.parseInt(m[1], 10);
            if (Number.isSafeInteger(parsed) && parsed > 0) {
              totalLength = parsed;
            }
          }
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0) {
          if (++retries > 1) return null;
          continue;
        }
        parts.push(buf);
        cursor += buf.byteLength;
        if (res.status === 200 && cursor > start) {
          break;
        }
      }
      const joined = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      if (joined.byteLength > expected) {
        return joined.subarray(0, expected);
      }
      return joined;
    };

    try {
      let fullBuffer: Buffer | null = null;

      // Fast path: if totalLength is unknown, probe chunk 0 first to discover Content-Range total
      const chunkBytes = this.backgroundThrottled ? 512 * 1024 : DOWNLOAD_CHUNK_BYTES;
      let firstChunk: Buffer | null = null;
      if (!totalLength || totalLength <= 0) {
        const probeEnd = chunkBytes - 1;
        const res = await fetch(resolved.url, {
          headers: {
            'User-Agent': userAgent,
            Range: `bytes=0-${probeEnd}`,
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok && res.status !== 206) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        const ct = res.headers.get('content-type');
        if (ct) contentType = ct.split(';')[0]?.trim() || contentType;
        const cr = res.headers.get('content-range');
        if (cr) {
          const m = /\/(\d+)$/.exec(cr.trim());
          if (m?.[1]) {
            const parsed = Number.parseInt(m[1], 10);
            if (Number.isSafeInteger(parsed) && parsed > 0) {
              totalLength = parsed;
            }
          }
        }
        firstChunk = Buffer.from(await res.arrayBuffer());
        if (firstChunk.byteLength === 0) return;
        offset = firstChunk.byteLength;
        if (res.status === 200 && (!totalLength || offset >= totalLength)) {
          fullBuffer = firstChunk;
        }
      }

      // Parallel 4x1MB download for normal tracks (<= 48 MB) -> finishes in ~130-200ms.
      // When unfocused/gaming (`backgroundThrottled`), drop to 1 sequential 512 KB stream with
      // gentle 150ms yields between chunks to avoid router bufferbloat / ping spikes.
      if (
        !fullBuffer &&
        totalLength !== undefined &&
        totalLength > 0 &&
        totalLength <= PARALLEL_MAX_TOTAL_BYTES
      ) {
        const ranges: Array<{ start: number; end: number }> = [];
        for (let pos = offset; pos < totalLength; pos += chunkBytes) {
          ranges.push({
            start: pos,
            end: Math.min(totalLength - 1, pos + chunkBytes - 1),
          });
        }

        const results = new Array<Buffer | null>(ranges.length).fill(null);
        let nextIdx = 0;
        let failed = false;
        const workerCount = this.backgroundThrottled
          ? 1
          : Math.min(PARALLEL_DOWNLOAD_CONCURRENCY, ranges.length);

        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!failed && nextIdx < ranges.length) {
              const i = nextIdx++;
              const { start, end } = ranges[i]!;
              const slice = await fetchExactRange(start, end);
              if (!slice || slice.byteLength !== end - start + 1) {
                failed = true;
                return;
              }
              results[i] = slice;
              if (this.backgroundThrottled && nextIdx < ranges.length) {
                await new Promise((r) => setTimeout(r, 150));
              }
            }
          }),
        );

        if (failed) return;
        const allParts: Buffer[] = [];
        if (firstChunk) allParts.push(firstChunk);
        for (const r of results) {
          if (!r) return;
          allParts.push(r);
        }
        const combined = Buffer.concat(allParts);
        if (combined.byteLength !== totalLength) return;
        fullBuffer = combined;
        offset = combined.byteLength;
      }

      // Sequential fallback for huge (> 48 MB) or unknown-length streams (capped at 120 MB)
      if (!fullBuffer) {
        const chunks: Buffer[] = firstChunk ? [firstChunk] : [];
        while (true) {
          let end = offset + DOWNLOAD_CHUNK_BYTES - 1;
          if (totalLength && totalLength > 0) {
            end = Math.min(end, totalLength - 1);
          }

          const res = await fetch(resolved.url, {
            headers: {
              'User-Agent': userAgent,
              Range: `bytes=${offset}-${end}`,
            },
            signal: AbortSignal.timeout(15_000),
          });

          if (!res.ok && res.status !== 206) {
            await res.body?.cancel().catch(() => undefined);
            return;
          }

          if (offset === 0) {
            const ct = res.headers.get('content-type');
            if (ct) contentType = ct.split(';')[0]?.trim() || contentType;
          }

          const cr = res.headers.get('content-range');
          if (cr) {
            const m = /\/(\d+)$/.exec(cr.trim());
            if (m?.[1]) {
              const parsed = Number.parseInt(m[1], 10);
              if (Number.isSafeInteger(parsed) && parsed > 0) {
                totalLength = parsed;
              }
            }
          }

          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength === 0) break;
          chunks.push(buf);
          offset += buf.byteLength;

          if (offset > 120 * 1024 * 1024) {
            return;
          }

          if (totalLength !== undefined && offset >= totalLength) {
            break;
          }
          if (buf.byteLength < DOWNLOAD_CHUNK_BYTES && res.status === 200) {
            break;
          }
        }

        if (offset <= 0) return;
        if (totalLength !== undefined && offset !== totalLength) {
          return;
        }
        fullBuffer = Buffer.concat(chunks, offset);
      }

      const now = Date.now();
      const meta: CachedAudioMetadata = {
        cacheKey,
        hash,
        ext,
        contentType,
        codec: resolved.codec ?? null,
        bitrateKbps: resolved.bitrateKbps ?? null,
        sampleRate: resolved.sampleRate ?? null,
        itag: resolved.itag ?? null,
        loudnessDb: resolved.loudnessDb ?? null,
        sizeBytes: fullBuffer.byteLength,
        cachedAt: new Date(now).toISOString(),
        lastAccessedAt: now,
        track: {
          identifier: trackHint.identifier || hash,
          title: trackHint.title || 'Cached Track',
          author: trackHint.author || 'Unknown Artist',
          durationMs: trackHint.durationMs ?? 0,
          uri: trackHint.uri ?? null,
          artworkUrl: trackHint.artworkUrl ?? null,
          source: trackHint.source ?? 'youtube',
        },
      };

      // Expose in RAM hot-track buffer immediately so seeks hit memory in <1ms even before disk flush completes
      this.storeHotBuffer(cacheKey, fullBuffer, meta);

      await fs.promises.writeFile(partPath, fullBuffer);
      await fs.promises.rename(partPath, finalPath);
      await fs.promises.writeFile(metaPath, JSON.stringify(meta), 'utf8');
      await this.evictIfNeeded();
    } catch {
      await fs.promises.unlink(partPath).catch(() => undefined);
    }
  }

  private async collectDiskEntries(): Promise<{
    entries: DiskCacheEntry[];
    audioBytes: number;
    artworkBytes: number;
    lyricsBytes: number;
  }> {
    const entries: DiskCacheEntry[] = [];
    let audioBytes = 0;
    let artworkBytes = 0;
    let lyricsBytes = 0;

    // 1. Audio entries
    try {
      const files = await fs.promises.readdir(this.audioDir);
      for (const name of files) {
        if (name.endsWith('.part') || name.endsWith('.meta.json')) continue;
        const dataPath = path.join(this.audioDir, name);
        const hash = path.parse(name).name;
        const metaPath = path.join(this.audioDir, `${hash}.meta.json`);
        try {
          const st = await fs.promises.stat(dataPath);
          if (!st.isFile()) continue;
          let size = st.size;
          let lastAccess = st.mtimeMs;
          try {
            const metaStat = await fs.promises.stat(metaPath);
            size += metaStat.size;
            const parsed = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')) as {
              lastAccessedAt?: number;
            };
            if (typeof parsed.lastAccessedAt === 'number' && Number.isFinite(parsed.lastAccessedAt)) {
              lastAccess = Math.max(st.mtimeMs, parsed.lastAccessedAt);
            }
          } catch {
            // Meta optional
          }
          audioBytes += size;
          entries.push({
            kind: 'audio',
            dataPath,
            metaPath: fs.existsSync(metaPath) ? metaPath : null,
            sizeBytes: size,
            lastAccessedAt: lastAccess,
          });
        } catch {
          // Skip vanished file
        }
      }
    } catch {
      // Ignore missing dir
    }

    // 2. Artwork entries
    try {
      const files = await fs.promises.readdir(this.artworkDir);
      for (const name of files) {
        if (!name.endsWith('.bin')) continue;
        const dataPath = path.join(this.artworkDir, name);
        const hash = name.slice(0, -4);
        const metaPath = path.join(this.artworkDir, `${hash}.json`);
        try {
          const st = await fs.promises.stat(dataPath);
          if (!st.isFile()) continue;
          let size = st.size;
          try {
            const ms = await fs.promises.stat(metaPath);
            size += ms.size;
          } catch {
            // Optional
          }
          artworkBytes += size;
          entries.push({
            kind: 'artwork',
            dataPath,
            metaPath: fs.existsSync(metaPath) ? metaPath : null,
            sizeBytes: size,
            lastAccessedAt: st.mtimeMs,
          });
        } catch {
          // Skip
        }
      }
    } catch {
      // Ignore
    }

    // 3. Lyrics disk entries
    try {
      const files = await fs.promises.readdir(this.lyricsDir);
      for (const name of files) {
        if (name.endsWith('.part')) continue;
        const dataPath = path.join(this.lyricsDir, name);
        try {
          const st = await fs.promises.stat(dataPath);
          if (!st.isFile()) continue;
          lyricsBytes += st.size;
          entries.push({
            kind: 'lyrics',
            dataPath,
            metaPath: null,
            sizeBytes: st.size,
            lastAccessedAt: st.mtimeMs,
          });
        } catch {
          // Skip
        }
      }
    } catch {
      // Ignore
    }

    return { entries, audioBytes, artworkBytes, lyricsBytes };
  }

  /**
   * Enforces the configured max cache size by evicting oldest least-recently-used
   * entries first until total size drops to <= 95% of maxBytes.
   */
  async evictIfNeeded(): Promise<number> {
    const maxBytes = this.getMaxSizeBytes();
    if (maxBytes === null || maxBytes <= 0) return 0;
    if (this.evictInFlight) return 0;
    this.evictInFlight = true;

    let evictedCount = 0;
    try {
      const { entries, audioBytes, artworkBytes, lyricsBytes } = await this.collectDiskEntries();
      let totalBytes = audioBytes + artworkBytes + lyricsBytes;
      if (totalBytes <= maxBytes) return 0;

      const targetBytes = Math.floor(maxBytes * 0.95);
      entries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

      for (const entry of entries) {
        if (totalBytes <= targetBytes) break;
        await fs.promises.unlink(entry.dataPath).catch(() => undefined);
        if (entry.metaPath) {
          await fs.promises.unlink(entry.metaPath).catch(() => undefined);
        }
        totalBytes -= entry.sizeBytes;
        evictedCount += 1;
      }

      if (evictedCount > 0) {
        log.info(`LRU evicted ${evictedCount} cached media item(s) to honor cache limit.`);
      }
      return evictedCount;
    } finally {
      this.evictInFlight = false;
    }
  }

  async listCachedTracks(): Promise<CachedTrackEntry[]> {
    const out: CachedTrackEntry[] = [];
    try {
      const files = await fs.promises.readdir(this.audioDir);
      for (const name of files) {
        if (!name.endsWith('.meta.json')) continue;
        const metaPath = path.join(this.audioDir, name);
        try {
          const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')) as CachedAudioMetadata;
          const dataPath = path.join(this.audioDir, `${meta.hash}${meta.ext}`);
          if (!fs.existsSync(dataPath)) continue;

          const track: CachedTrackEntry = {
            encoded: '',
            identifier: meta.track.identifier,
            title: meta.track.title,
            author: meta.track.author,
            durationMs: meta.track.durationMs,
            isStream: false,
            isSeekable: true,
            uri: meta.track.uri,
            artworkUrl: meta.track.artworkUrl,
            source: meta.track.source,
            isrc: null,
            localPath: null,
            requester: null,
            loudnessDb: meta.loudnessDb ?? null,
            cacheKey: meta.cacheKey,
            sizeBytes: meta.sizeBytes,
            cachedAt: meta.cachedAt,
            lastAccessedAt: new Date(meta.lastAccessedAt || Date.now()).toISOString(),
            codec: meta.codec,
          };
          out.push(track);
        } catch {
          // Skip corrupt meta
        }
      }
    } catch {
      // Ignore missing dir
    }

    out.sort((a, b) => Date.parse(b.lastAccessedAt) - Date.parse(a.lastAccessedAt));
    return out;
  }

  async getStats(
    localMusicService?: LocalMusicService,
    cacheRepo?: CacheRepository,
  ): Promise<MediaCacheStats> {
    this.ensureDirsSync();
    const { audioBytes, artworkBytes, lyricsBytes } = await this.collectDiskEntries();

    const localFiles = localMusicService?.listFiles() ?? [];
    const yourMusicBytes = localFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0);

    const dbCacheStats = cacheRepo?.stats();
    const totalLyricsBytes = lyricsBytes + (dbCacheStats?.totalBytes ?? 0);
    const cacheBytes = audioBytes + artworkBytes + totalLyricsBytes;

    let cachedTrackCount = 0;
    try {
      const files = await fs.promises.readdir(this.audioDir);
      cachedTrackCount = files.filter((f) => f.endsWith('.meta.json')).length;
    } catch {
      cachedTrackCount = 0;
    }

    let freeDiskBytes = 0;
    let totalDiskBytes = 0;
    try {
      const sfs = await fs.promises.statfs(this.cacheDir);
      freeDiskBytes = Number(sfs.bavail) * Number(sfs.bsize);
      totalDiskBytes = Number(sfs.blocks) * Number(sfs.bsize);
    } catch {
      // Non-fatal fallback
    }

    return {
      cacheDir: this.cacheDir,
      totalUsedBytes: yourMusicBytes + cacheBytes,
      yourMusicBytes,
      cacheBytes,
      audioCacheBytes: audioBytes,
      artworkCacheBytes: artworkBytes,
      lyricsCacheBytes: totalLyricsBytes,
      freeDiskBytes,
      totalDiskBytes,
      maxCacheSizeGb: this.maxSizeGb,
      maxCacheSizeBytes: this.getMaxSizeBytes(),
      cachedTrackCount,
      localTrackCount: localFiles.length,
    };
  }

  async clearAll(cacheRepo?: CacheRepository): Promise<void> {
    this.hotBuffers.clear();
    const dirs = [this.audioDir, this.artworkDir, this.lyricsDir];
    for (const dir of dirs) {
      try {
        const files = await fs.promises.readdir(dir);
        for (const name of files) {
          if (name.endsWith('.part')) continue;
          await fs.promises.unlink(path.join(dir, name)).catch(() => undefined);
        }
      } catch {
        // Ignore missing dir
      }
    }
    cacheRepo?.clearAll();
  }
}

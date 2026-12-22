import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import Fastify from 'fastify';
import { AudioSourceService } from '../src/audio/audioSourceService.js';
import { LocalMusicService } from '../src/services/localMusicService.js';
import { MediaCacheService } from '../src/services/mediaCacheService.js';
import { registerAudioStreamRoutes } from '../src/bridge/routes/audioStream.js';
import { registerCacheRoutes } from '../src/bridge/routes/cache.js';

describe('MediaCacheService & /api/cache routes', () => {
  let tmpDir: string;
  let cacheDir: string;
  let musicDir: string;
  let mediaCache: MediaCacheService;
  let localMusic: LocalMusicService;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-cache-test-'));
    cacheDir = path.join(tmpDir, 'media-cache');
    musicDir = path.join(tmpDir, 'music');
    fs.mkdirSync(musicDir, { recursive: true });
    mediaCache = new MediaCacheService(cacheDir);
    localMusic = new LocalMusicService(musicDir);
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores audio atomically and serves HTTP 206 with X-Cache: HIT from disk', async () => {
    const uri = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const cacheKey = `${uri}::opus`;
    const payload = Buffer.alloc(64 * 1024, 0x41);

    const stored = await mediaCache.putAudioBuffer(cacheKey, payload, {
      contentType: 'audio/webm',
      codec: 'Opus 48kHz',
      bitrateKbps: 160,
      sampleRate: 48000,
      itag: 251,
      loudnessDb: -7.2,
      track: {
        identifier: 'dQw4w9WgXcQ',
        title: 'Never Gonna Give You Up',
        author: 'Rick Astley',
        durationMs: 213000,
        uri,
        artworkUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        source: 'youtube',
      },
    });

    assert.equal(stored.meta.sizeBytes, payload.byteLength);
    assert.ok(fs.existsSync(stored.filePath));

    const hit = mediaCache.getAudioEntry(cacheKey);
    assert.ok(hit);
    assert.equal(hit.meta.track.title, 'Never Gonna Give You Up');

    const app = Fastify({ logger: false });
    const audioSource = new AudioSourceService({ localMusicService: localMusic });
    registerAudioStreamRoutes(app, {
      localMusicService: localMusic,
      audioSourceService: audioSource,
      mediaCacheService: mediaCache,
    });
    registerCacheRoutes(app, {
      mediaCacheService: mediaCache,
      localMusicService: localMusic,
    });

    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/audio/stream?identifier=dQw4w9WgXcQ&uri=${encodeURIComponent(uri)}&prefer=opus`,
      headers: {
        Range: 'bytes=0-1023',
      },
    });

    assert.equal(streamRes.statusCode, 206);
    assert.equal(streamRes.headers['x-cache'], 'HIT');
    assert.equal(streamRes.headers['content-range'], `bytes 0-1023/${payload.byteLength}`);
    assert.equal(streamRes.headers['x-audio-codec'], 'Opus 48kHz');
    assert.equal(streamRes.rawPayload.byteLength, 1024);

    const statsRes = await app.inject({ method: 'GET', url: '/api/cache/stats' });
    assert.equal(statsRes.statusCode, 200);
    const stats = statsRes.json() as { audioCacheBytes: number; cachedTrackCount: number; maxCacheSizeGb: number | null };
    assert.ok(stats.audioCacheBytes >= payload.byteLength);
    assert.equal(stats.cachedTrackCount, 1);
    assert.equal(stats.maxCacheSizeGb, 3);

    const tracksRes = await app.inject({ method: 'GET', url: '/api/cache/tracks' });
    assert.equal(tracksRes.statusCode, 200);
    const tracksBody = tracksRes.json() as { tracks: Array<{ identifier: string }> };
    assert.equal(tracksBody.tracks.length, 1);
    assert.equal(tracksBody.tracks[0]?.identifier, 'dQw4w9WgXcQ');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/cache/config',
      payload: { maxCacheSizeGb: 10 },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal((patchRes.json() as { maxCacheSizeGb: number | null }).maxCacheSizeGb, 10);

    const delRes = await app.inject({ method: 'DELETE', url: '/api/cache' });
    assert.equal(delRes.statusCode, 200);
    assert.equal((delRes.json() as { cachedTrackCount: number }).cachedTrackCount, 0);
    assert.equal(mediaCache.getAudioEntry(cacheKey), null);

    await app.close();
  });

  it('evicts oldest-accessed entries first when exceeding max cache bytes', async () => {
    const lruDir = path.join(tmpDir, 'lru-cache');
    const lruCache = new MediaCacheService(lruDir);
    lruCache.setMaxSizeBytesForTest(2500);

    const buf = Buffer.alloc(1024, 0x55);
    await lruCache.putAudioBuffer('track-old::opus', buf, {
      contentType: 'audio/webm',
      track: { identifier: 'old', title: 'Old', author: 'A' },
    });
    await new Promise((r) => setTimeout(r, 25));
    await lruCache.putAudioBuffer('track-mid::opus', buf, {
      contentType: 'audio/webm',
      track: { identifier: 'mid', title: 'Mid', author: 'B' },
    });
    await new Promise((r) => setTimeout(r, 25));
    await lruCache.putAudioBuffer('track-new::opus', buf, {
      contentType: 'audio/webm',
      track: { identifier: 'new', title: 'New', author: 'C' },
    });

    await lruCache.evictIfNeeded();

    assert.equal(lruCache.getAudioEntry('track-old::opus'), null, 'oldest entry should be evicted');
    assert.ok(lruCache.getAudioEntry('track-new::opus'), 'newest entry should be retained');
  });

  it('serves hot in-memory audio buffers with X-Cache-Tier: RAM and clears them on clearAll()', async () => {
    const hotDir = path.join(tmpDir, 'hot-ram-cache');
    const hotCache = new MediaCacheService(hotDir);
    const uri = 'https://www.youtube.com/watch?v=hotRamTest1';
    const cacheKey = `${uri}::opus`;
    const payload = Buffer.alloc(32 * 1024, 0x5a);

    await hotCache.putAudioBuffer(cacheKey, payload, {
      contentType: 'audio/webm',
      codec: 'Opus 48kHz',
      bitrateKbps: 160,
      sampleRate: 48000,
      track: { identifier: 'yt:hotRamTest1', title: 'Hot RAM Track', uri, source: 'ytmusic' },
    });

    const ramHit = hotCache.getHotAudioBuffer(cacheKey);
    assert.ok(ramHit);
    assert.equal(ramHit.buffer.byteLength, payload.byteLength);

    const app = Fastify({ logger: false });
    const audioSource = new AudioSourceService({ localMusicService: localMusic });
    registerAudioStreamRoutes(app, {
      localMusicService: localMusic,
      audioSourceService: audioSource,
      mediaCacheService: hotCache,
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/audio/stream?uri=${encodeURIComponent(uri)}&prefer=opus`,
      headers: { range: 'bytes=1024-2047' },
    });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['x-cache'], 'HIT');
    assert.equal(res.headers['x-cache-tier'], 'RAM');
    assert.equal(res.headers['content-range'], `bytes 1024-2047/${payload.byteLength}`);
    assert.equal(res.rawPayload.byteLength, 1024);

    await hotCache.clearAll();
    assert.equal(hotCache.getHotAudioBuffer(cacheKey), null);
    await app.close();
  });

  it('toggles background throttling cleanly for low-impact gaming mode', () => {
    const throttleDir = path.join(tmpDir, 'throttle-cache');
    const throttleCache = new MediaCacheService(throttleDir);
    assert.equal(throttleCache.isBackgroundThrottled(), false);
    throttleCache.setBackgroundThrottle(true);
    assert.equal(throttleCache.isBackgroundThrottled(), true);
    throttleCache.setBackgroundThrottle(false);
    assert.equal(throttleCache.isBackgroundThrottled(), false);
  });
});

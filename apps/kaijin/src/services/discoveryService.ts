import { and, eq } from 'drizzle-orm';
import {
  DEFAULT_PROFILE_ID,
  getEquivalentTrackIds,
  parseCanonicalTrackId,
  sanitizeArtistName,
  sanitizeDailyMixSubtitle,
  sanitizeTrackTitle,
  type BecauseYouListened,
  type DailyMix,
  type DiscoveryHomeResponse,
  type Track,
} from '@kaijin-re-zero/shared';
import type { AudioSourceService } from '../audio/audioSourceService.js';
import type { PlayerController } from '../audio/playerController.js';
import type { DbClient } from '../db/client.js';
import type { FavoritesRepository } from '../db/repositories/favoritesRepo.js';
import type { HistoryRepository } from '../db/repositories/historyRepo.js';
import { dailyMixCache } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import {
  extractYoutubeVideoId,
  fastYoutubeSearch,
  fetchYoutubeRelatedTracks,
} from './fastYoutubeService.js';

const log = createLogger('service:discovery');

const TARGET_MIX_SIZE = 20;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function getTodayDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeTrackKey(track: Pick<Track, 'identifier' | 'title' | 'author'>): string {
  if (track.identifier) {
    return `id:${parseCanonicalTrackId(track.identifier).canonicalId}`;
  }
  return `ta:${track.title.trim().toLowerCase()}::${track.author.trim().toLowerCase()}`;
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

export class DiscoveryService {
  constructor(
    private readonly dbClient: DbClient,
    private readonly controller: PlayerController,
    private readonly historyRepo: HistoryRepository,
    private readonly favoritesRepo: FavoritesRepository,
    private readonly audioSourceService?: AudioSourceService,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  async getDailyMix(forceRefresh = false): Promise<DailyMix> {
    const dateKey = getTodayDateKey();

    if (!forceRefresh) {
      const cached = this.loadCachedMix(dateKey);
      if (cached && cached.tracks.length > 0) {
        return cached;
      }
    }

    const mix = await this.generateDailyMix(dateKey);
    if (mix.tracks.length > 0) {
      this.saveCachedMix(mix);
    }
    return mix;
  }

  getDismissedIdentifiers(): Set<string> {
    const pid = this.getActiveProfileId();
    try {
      const rows = this.dbClient.sqlite
        .prepare<[string], { track_identifier: string }>(
          'SELECT track_identifier FROM dismissed_tracks WHERE profile_id = ?',
        )
        .all(pid);
      const set = new Set<string>();
      for (const r of rows) {
        for (const variant of getEquivalentTrackIds(r.track_identifier)) {
          set.add(variant);
        }
      }
      return set;
    } catch {
      return new Set();
    }
  }

  dismissTrack(trackIdentifier: string): void {
    const pid = this.getActiveProfileId();
    const id = trackIdentifier.trim();
    if (!id) return;
    this.dbClient.sqlite
      .prepare(
        `INSERT INTO dismissed_tracks (profile_id, track_identifier, dismissed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id, track_identifier) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
      )
      .run(pid, id, new Date().toISOString());
    this.clearCache();
  }

  async getHomeDiscovery(): Promise<DiscoveryHomeResponse> {
    const dismissed = this.getDismissedIdentifiers();
    const isDismissed = (t: Track) =>
      getEquivalentTrackIds(t.identifier).some((v) => dismissed.has(v));

    const [dailyMix, becauseYouListened] = await Promise.all([
      this.getDailyMix(false),
      this.buildBecauseYouListened(),
    ]);
    const rediscover = this.buildRediscover().filter((t) => !isDismissed(t));

    return {
      dailyMix: {
        ...dailyMix,
        tracks: dailyMix.tracks.filter((t) => !isDismissed(t)),
      },
      becauseYouListened: becauseYouListened
        ? {
            ...becauseYouListened,
            tracks: becauseYouListened.tracks.filter((t) => !isDismissed(t)),
          }
        : null,
      rediscover,
    };
  }

  clearCache(): void {
    const pid = this.getActiveProfileId();
    this.dbClient.db
      .delete(dailyMixCache)
      .where(eq(dailyMixCache.profileId, pid))
      .run();
  }

  async getRelatedTracks(
    seed: Track,
    excludeIds: string[] = [],
    limit = 6,
  ): Promise<Track[]> {
    const clampedLimit = Math.max(1, Math.min(15, limit));
    const excludedIds = new Set<string>();
    const addExcluded = (id: string | null | undefined) => {
      for (const v of getEquivalentTrackIds(id)) excludedIds.add(v);
    };

    for (const recentId of this.historyRepo.getRecentIdentifiers(35)) {
      addExcluded(recentId);
    }
    for (const dismissedId of this.getDismissedIdentifiers()) {
      addExcluded(dismissedId);
    }
    addExcluded(seed.identifier);
    for (const id of excludeIds) {
      addExcluded(id);
    }

    const seedTitleKey = `ta:${sanitizeTrackTitle(seed.title, seed.author).toLowerCase()}::${sanitizeArtistName(seed.author).toLowerCase()}`;
    const seenKeys = new Set<string>([seedTitleKey]);
    const results: Track[] = [];

    const tryPush = (candidate: Track): boolean => {
      if (!candidate.identifier) return false;
      if (getEquivalentTrackIds(candidate.identifier).some((v) => excludedIds.has(v))) {
        return false;
      }
      if (candidate.isStream) return false;
      if (candidate.durationMs > 15 * 60 * 1000) return false;
      const tKey = `ta:${sanitizeTrackTitle(candidate.title, candidate.author).toLowerCase()}::${sanitizeArtistName(candidate.author).toLowerCase()}`;
      if (seenKeys.has(tKey)) return false;
      addExcluded(candidate.identifier);
      seenKeys.add(tKey);
      results.push(candidate);
      return true;
    };

    // 1. Primary: YT Music Up Next / radio via AudioSourceService (or direct InnerTube fallback)
    const ytId = extractYoutubeVideoId(seed.uri ?? seed.identifier);
    if (ytId) {
      const related = this.audioSourceService
        ? await this.audioSourceService.getUpNext(ytId, clampedLimit * 2)
        : await fetchYoutubeRelatedTracks(ytId, clampedLimit * 2);
      for (const item of related) {
        tryPush(item);
        if (results.length >= clampedLimit) return results;
      }
    }

    // 2. Fallback: YouTube Music search by clean artist + title
    const cleanArtist = sanitizeArtistName(seed.author);
    const cleanTitle = sanitizeTrackTitle(seed.title, seed.author);
    const query =
      cleanArtist && cleanArtist !== 'Unknown Artist'
        ? `${cleanArtist} ${cleanTitle} mix`
        : `${cleanTitle} mix`;

    try {
      const searched = this.audioSourceService
        ? (await this.audioSourceService.search(query, 'ytmusic', 12)).tracks
        : await fastYoutubeSearch(query, 12, 'ytmusic');
      for (const item of searched) {
        tryPush(item);
        if (results.length >= clampedLimit) return results;
      }
    } catch (err) {
      log.debug(`Related fallback search failed for "${query}":`, err);
    }

    return results;
  }

  private loadCachedMix(dateKey: string): DailyMix | null {
    const pid = this.getActiveProfileId();
    const row = this.dbClient.db
      .select()
      .from(dailyMixCache)
      .where(and(eq(dailyMixCache.profileId, pid), eq(dailyMixCache.dateKey, dateKey)))
      .get();
    if (!row) return null;

    try {
      const seedArtists = JSON.parse(row.seedArtistsJson || '[]') as string[];
      const rawTracks = JSON.parse(row.tracksJson || '[]') as Track[];
      const tracks = Array.isArray(rawTracks)
        ? rawTracks.map((t) =>
            t.isStream && (t.durationMs > 0 || t.source !== 'youtube')
              ? { ...t, isStream: false, isSeekable: true }
              : t,
          )
        : [];
      const parsedSeedArtists = Array.isArray(seedArtists) ? seedArtists : [];
      return {
        dateKey: row.dateKey,
        generatedAt: row.generatedAt,
        subtitle: sanitizeDailyMixSubtitle(row.subtitle, parsedSeedArtists),
        seedArtists: parsedSeedArtists,
        tracks,
      };
    } catch {
      return null;
    }
  }

  private saveCachedMix(mix: DailyMix): void {
    const pid = this.getActiveProfileId();
    this.dbClient.sqlite
      .prepare(
        `INSERT INTO daily_mix_cache (profile_id, date_key, subtitle, seed_artists_json, tracks_json, generated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id, date_key) DO UPDATE SET
           subtitle = excluded.subtitle,
           seed_artists_json = excluded.seed_artists_json,
           tracks_json = excluded.tracks_json,
           generated_at = excluded.generated_at`,
      )
      .run(
        pid,
        mix.dateKey,
        mix.subtitle,
        JSON.stringify(mix.seedArtists),
        JSON.stringify(mix.tracks),
        mix.generatedAt,
      );
  }

  private async generateDailyMix(dateKey: string): Promise<DailyMix> {
    const seen = new Set<string>();
    const familiarPool: Track[] = [];
    const freshPool: Track[] = [];
    const seedArtistsSet = new Set<string>();

    const favorites = this.favoritesRepo.list();
    const stats = this.historyRepo.getStats(15);
    const recent = this.historyRepo.listRecent({ limit: 30, unique: true });

    const addUnique = (target: Track[], track: Track): boolean => {
      const key = normalizeTrackKey(track);
      const titleKey = `ta:${track.title.trim().toLowerCase()}::${track.author.trim().toLowerCase()}`;
      if (seen.has(key) || seen.has(titleKey)) return false;
      seen.add(key);
      seen.add(titleKey);
      target.push(track);
      return true;
    };

    // ~40% familiar tracks (8 tracks) from favorites + top played
    const familiarCandidates = shuffleArray<Track>([
      ...favorites.slice(0, 12),
      ...stats.topTracks.map((t) => t.track),
      ...recent.slice(0, 10),
    ]);

    for (const track of familiarCandidates) {
      if (familiarPool.length >= 8) break;
      if (addUnique(familiarPool, track) && track.author && track.author !== 'Unknown Artist') {
        seedArtistsSet.add(track.author);
      }
    }

    for (const artistStat of stats.topArtists.slice(0, 5)) {
      if (artistStat.author) seedArtistsSet.add(artistStat.author);
    }

    const seedArtists = Array.from(seedArtistsSet).slice(0, 4);

    // ~60% fresh related tracks via in-process AudioSourceService when ready
    if (this.controller.isAudioEngineReady() && seedArtists.length > 0) {
      const queries = seedArtists.slice(0, 3).map((artist) => `${artist} mix`);
      for (const q of queries) {
        if (freshPool.length >= TARGET_MIX_SIZE - familiarPool.length) break;
        try {
          const res = await this.controller.search(q, 'ytmusic', 8);
          for (const candidate of res.tracks) {
            if (freshPool.length >= TARGET_MIX_SIZE - familiarPool.length) break;
            addUnique(freshPool, candidate);
          }
        } catch (err) {
          log.debug(`Daily mix related search failed for "${q}":`, err);
        }
      }
    }

    // Fill remainder from familiar candidates if fewer remote tracks returned
    for (const track of familiarCandidates) {
      if (familiarPool.length + freshPool.length >= TARGET_MIX_SIZE) break;
      addUnique(familiarPool, track);
    }

    // Interleave familiar & fresh tracks smoothly
    const combined: Track[] = [];
    const shuffledFamiliar = shuffleArray(familiarPool);
    const shuffledFresh = shuffleArray(freshPool);
    const maxLen = Math.max(shuffledFamiliar.length, shuffledFresh.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i < shuffledFamiliar.length) combined.push(shuffledFamiliar[i]);
      if (i < shuffledFresh.length) combined.push(shuffledFresh[i]);
    }

    const rawSubtitle =
      seedArtists.length > 0
        ? `Made with ${seedArtists.slice(0, 3).join(', ')}`
        : 'Curated from your listening history and favorites';
    const subtitle = sanitizeDailyMixSubtitle(rawSubtitle, seedArtists);

    return {
      dateKey,
      generatedAt: new Date().toISOString(),
      subtitle,
      seedArtists,
      tracks: combined.slice(0, 25),
    };
  }

  private async buildBecauseYouListened(): Promise<BecauseYouListened | null> {
    const recent = this.historyRepo.listRecent({ limit: 5, unique: true });
    const seed = recent.find((t) => t.author && t.author !== 'Unknown Artist') ?? recent[0];
    if (!seed) return null;

    const tracks: Track[] = [];
    const seen = new Set<string>([normalizeTrackKey(seed)]);

    if (this.controller.isAudioEngineReady()) {
      try {
        const query =
          seed.author && seed.author !== 'Unknown Artist'
            ? `${seed.author} ${seed.title}`
            : seed.title;
        const res = await this.controller.search(query, 'ytmusic', 10);
        for (const candidate of res.tracks) {
          const key = normalizeTrackKey(candidate);
          if (seen.has(key)) continue;
          seen.add(key);
          tracks.push(candidate);
          if (tracks.length >= 8) break;
        }
      } catch (err) {
        log.debug(`Because-you-listened search failed for "${seed.title}":`, err);
      }
    }

    if (tracks.length === 0) return null;

    return {
      seedTitle: seed.title,
      seedAuthor: seed.author,
      seedArtworkUrl: seed.artworkUrl,
      tracks,
    };
  }

  private buildRediscover(): Track[] {
    const pid = this.getActiveProfileId();
    const favs = this.favoritesRepo.list();
    if (favs.length === 0) return [];

    const lastPlayedRows = this.dbClient.sqlite
      .prepare<[string], { track_identifier: string; last_played_at: string }>(
        `SELECT track_identifier, MAX(played_at) AS last_played_at
         FROM listening_history
         WHERE profile_id = ?
         GROUP BY track_identifier`,
      )
      .all(pid);

    const lastPlayedMap = new Map<string, number>();
    for (const row of lastPlayedRows) {
      const ts = Date.parse(row.last_played_at);
      if (Number.isFinite(ts)) {
        for (const variant of getEquivalentTrackIds(row.track_identifier)) {
          const prev = lastPlayedMap.get(variant) ?? 0;
          if (ts > prev) lastPlayedMap.set(variant, ts);
        }
      }
    }

    const cutoff = Date.now() - FOURTEEN_DAYS_MS;
    const stale = favs.filter((f) => {
      const last = lastPlayedMap.get(f.identifier);
      return last === undefined || last < cutoff;
    });

    if (stale.length > 0) {
      return stale.slice(0, 10);
    }

    const sortedByOldest = [...favs].sort((a, b) => {
      const tsA = lastPlayedMap.get(a.identifier) ?? 0;
      const tsB = lastPlayedMap.get(b.identifier) ?? 0;
      return tsA - tsB;
    });
    return sortedByOldest.slice(0, 10);
  }
}

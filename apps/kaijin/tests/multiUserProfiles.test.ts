import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import {
  DEFAULT_PROFILE_ID,
  PlaybackSessionSchema,
  createDefaultProfilePreferences,
  createFlatEqBands,
  type Track,
} from '@kaijin-re-zero/shared';
import { createDbClient } from '../src/db/client.js';
import {
  getAppliedMigrationVersions,
  rollbackMigration,
  runMigrations,
} from '../src/db/migrations.js';
import { EqRepository } from '../src/db/repositories/eqRepo.js';
import { FavoritesRepository } from '../src/db/repositories/favoritesRepo.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';
import { PlaylistsRepository } from '../src/db/repositories/playlistsRepo.js';
import { ProfileRepository } from '../src/db/repositories/profileRepo.js';
import { SearchHistoryRepository } from '../src/db/repositories/searchHistoryRepo.js';
import { SessionRepository } from '../src/db/repositories/sessionRepo.js';
import { ArtistProfileService } from '../src/services/artistProfileService.js';
import { DiscoveryService } from '../src/services/discoveryService.js';
import { LocalMusicService } from '../src/services/localMusicService.js';

const TRACK_METAL: Track = {
  encoded: '',
  identifier: 'yt:metal000001',
  title: 'Iron Tempest',
  author: 'Steel Vanguard',
  durationMs: 220_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://music.youtube.com/watch?v=metal000001',
  artworkUrl: null,
  source: 'ytmusic',
  localPath: null,
};

const TRACK_JAZZ: Track = {
  encoded: '',
  identifier: 'yt:jazz0000002',
  title: 'Midnight Blue Note',
  author: 'Velvet Quartet',
  durationMs: 240_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://music.youtube.com/watch?v=jazz0000002',
  artworkUrl: null,
  source: 'ytmusic',
  localPath: null,
};

const TRACK_SHARED: Track = {
  encoded: '',
  identifier: 'yt:shared00003',
  title: 'Crossroads',
  author: 'Studio Ensemble',
  durationMs: 200_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://music.youtube.com/watch?v=shared00003',
  artworkUrl: null,
  source: 'ytmusic',
  localPath: null,
};

function makeSession(track: Track, positionMs: number) {
  return PlaybackSessionSchema.parse({
    currentTrack: track,
    upcoming: [],
    previous: [],
    positionMs,
    loop: 'off',
    autoplay: true,
    volume: 75,
    eqPreset: 'flat',
    eqBands: createFlatEqBands(),
    activeFilters: [],
    speedFx: {
      speed: 1,
      pitchSemitones: 0,
      linkSpeedToPitch: false,
      keepAcrossTracks: true,
      reverbEnabled: false,
    },
    updatedAt: new Date().toISOString(),
  });
}

describe('Multi-User Profiles: Migration v3, Total Isolation, Cold Start & Delete Cascade', () => {
  it('upgrades a real pre-v3 SQLite DB into Default Profile with pre-migration backup and 100% data preserved', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-prof-mig-'));
    const dbPath = path.join(tmpDir, 'kaijin.db');

    try {
      // 1. Create a real v2 database on disk
      const raw = new Database(dbPath);
      const schemaSql = fs.readFileSync(
        path.resolve(process.cwd(), 'apps/kaijin/src/db/schema.sql'),
        'utf8',
      );
      raw.exec(schemaSql);
      // Apply v1 & v2 only by running all then rolling back v3
      runMigrations(raw, dbPath);
      rollbackMigration(raw, 2);
      assert.equal(getAppliedMigrationVersions(raw).has(3), false);

      // Seed existing v2 user data across all per-profile tables
      raw
        .prepare(
          `INSERT INTO playlists (id, name, description) VALUES ('pl-1', 'My Roadtrip', 'Existing playlist')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO playlist_tracks (id, playlist_id, position, track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES ('pt-1', 'pl-1', 0, 'yt:metal000001', '', 'Iron Tempest', 'Steel Vanguard', 220000, 'ytmusic')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO favorites (track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES ('yt:metal000001', '', 'Iron Tempest', 'Steel Vanguard', 220000, 'ytmusic')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO listening_history (track_identifier, track_encoded, title, author, duration_ms, source, listened_ms, counted_play, play_session_id)
           VALUES ('yt:metal000001', '', 'Iron Tempest', 'Steel Vanguard', 220000, 'ytmusic', 140000, 1, 'sess-v2-1')`,
        )
        .run();
      raw
        .prepare(`INSERT INTO dismissed_tracks (track_identifier) VALUES ('yt:jazz0000002')`)
        .run();
      raw
        .prepare(
          `INSERT INTO eq_presets (name, bands_json, is_builtin) VALUES ('My Custom EQ', ?, 0)`,
        )
        .run(JSON.stringify(createFlatEqBands()));
      raw
        .prepare(`INSERT INTO session_state (id, payload_json) VALUES (1, ?)`)
        .run(JSON.stringify(makeSession(TRACK_METAL, 42_000)));
      raw.close();

      // Clear any backups from setup so we assert the v2 -> v3 backup specifically
      fs.rmSync(path.join(tmpDir, 'backups'), { recursive: true, force: true });

      // 2. Open with createDbClient -> runs pre-migration backup + Migration v3
      const client = createDbClient(dbPath);
      const backups = fs.readdirSync(path.join(tmpDir, 'backups')).filter((f) => f.includes('pre-v3'));
      assert.equal(backups.length, 1, 'Expected automatic pre-v3 backup file');
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(3), true);

      const profileRepo = new ProfileRepository(client);
      assert.equal(profileRepo.count(), 1);
      assert.equal(profileRepo.getActiveProfileId(), DEFAULT_PROFILE_ID);

      const plRepo = new PlaylistsRepository(client, () => DEFAULT_PROFILE_ID);
      const favRepo = new FavoritesRepository(client, () => DEFAULT_PROFILE_ID);
      const histRepo = new HistoryRepository(client, () => DEFAULT_PROFILE_ID);
      const eqRepo = new EqRepository(client, () => DEFAULT_PROFILE_ID);
      const sessRepo = new SessionRepository(client, () => DEFAULT_PROFILE_ID);

      assert.equal(plRepo.listSummaries().length, 1);
      assert.equal(plRepo.getById('pl-1')?.tracks.length, 1);
      assert.equal(favRepo.count(), 1);
      assert.equal(histRepo.getStats().totalPlays, 1);
      assert.equal(histRepo.getStats().totalDurationMs, 140_000);
      assert.ok(eqRepo.getByName('My Custom EQ'));
      assert.equal(sessRepo.get()?.positionMs, 42_000);
      assert.equal(sessRepo.get()?.currentTrack?.identifier, 'yt:metal000001');

      client.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces 100% isolation across playlists, stats, discovery, autoplay, artist plays, search, EQ, session, prefs, and cascades on delete', async () => {
    const client = createDbClient(':memory:');
    try {
      const profileRepo = new ProfileRepository(client);
      let activeProfileId = DEFAULT_PROFILE_ID;
      const getActive = () => activeProfileId;

      const favRepo = new FavoritesRepository(client, getActive);
      const histRepo = new HistoryRepository(client, getActive);
      const plRepo = new PlaylistsRepository(client, getActive);
      const eqRepo = new EqRepository(client, getActive);
      const sessRepo = new SessionRepository(client, getActive);
      const searchRepo = new SearchHistoryRepository(client, getActive);

      const fakeController = {
        isAudioEngineReady: () => false,
        search: async () => ({ tracks: [] }),
      } as unknown as Parameters<typeof DiscoveryService>[1];
      const discovery = new DiscoveryService(
        client,
        fakeController,
        histRepo,
        favRepo,
        undefined,
        getActive,
      );

      const localMusic = new LocalMusicService(os.tmpdir());
      const artistService = new ArtistProfileService(
        client,
        localMusic,
        async () => ({
          imageUrl: null,
          subscriberText: null,
          releases: [],
          tracks: [
            {
              track: TRACK_SHARED,
              viewCount: 1_000_000,
              publishedLabel: null,
              publishedDaysAgo: null,
            },
          ],
        }),
        getActive,
      );

      // Create Profile A (Alex — Metal) and Profile B (Maya — Jazz) + Profile C (Cold Start)
      const profileA = profileRepo.create({ name: 'Alex', avatarColor: '#38BDF8' });
      const profileB = profileRepo.create({ name: 'Maya', avatarColor: '#F472B6' });
      const profileC = profileRepo.create({ name: 'Fresh Guest', avatarColor: '#34D399' });

      // --- Populate Profile A ---
      activeProfileId = profileA.id;
      const plA = plRepo.create({ name: 'Favorites Mix' });
      plRepo.addTracks(plA.id, [TRACK_METAL]);
      favRepo.toggle(TRACK_METAL);
      histRepo.commitListeningSession({
        playSessionId: 'ps-a-1',
        track: TRACK_METAL,
        totalListenedMs: 150_000,
        countedPlay: true,
        isFinal: true,
      });
      histRepo.commitListeningSession({
        playSessionId: 'ps-a-shared',
        track: TRACK_SHARED,
        totalListenedMs: 130_000,
        countedPlay: true,
        isFinal: true,
      });
      discovery.dismissTrack(TRACK_JAZZ.identifier);
      eqRepo.save('Metal Punch', createFlatEqBands());
      searchRepo.record('thrash metal', 'ytmusic');
      sessRepo.save(makeSession(TRACK_METAL, 61_000));
      profileRepo.savePreferences(profileA.id, {
        ...createDefaultProfilePreferences(),
        theme: 'dark',
      });

      // --- Populate Profile B (same playlist name allowed!) ---
      activeProfileId = profileB.id;
      const plB = plRepo.create({ name: 'Favorites Mix' });
      plRepo.addTracks(plB.id, [TRACK_JAZZ]);
      favRepo.toggle(TRACK_JAZZ);
      histRepo.commitListeningSession({
        playSessionId: 'ps-b-1',
        track: TRACK_JAZZ,
        totalListenedMs: 180_000,
        countedPlay: true,
        isFinal: true,
      });
      discovery.dismissTrack(TRACK_METAL.identifier);
      eqRepo.save('Warm Jazz', createFlatEqBands());
      searchRepo.record('late night jazz', 'ytmusic');
      sessRepo.save(makeSession(TRACK_JAZZ, 95_000));
      profileRepo.savePreferences(profileB.id, {
        ...createDefaultProfilePreferences(),
        theme: 'light',
      });

      // --- Verify Profile A Isolation ---
      activeProfileId = profileA.id;
      assert.deepEqual(
        plRepo.listSummaries().map((p) => p.id),
        [plA.id],
      );
      assert.equal(favRepo.isFavorited(TRACK_METAL.identifier), true);
      assert.equal(favRepo.isFavorited(TRACK_JAZZ.identifier), false);
      assert.equal(histRepo.getStats().totalPlays, 2);
      assert.equal(histRepo.getStats().totalDurationMs, 280_000);
      assert.ok(eqRepo.getByName('Metal Punch'));
      assert.equal(eqRepo.getByName('Warm Jazz'), null);
      assert.deepEqual(
        searchRepo.list().map((s) => s.query),
        ['thrash metal'],
      );
      assert.equal(sessRepo.get()?.currentTrack?.identifier, TRACK_METAL.identifier);
      assert.equal(sessRepo.get()?.positionMs, 61_000);
      assert.equal(profileRepo.getPreferences(profileA.id)?.theme, 'dark');
      assert.equal(discovery.getDismissedIdentifiers().has(TRACK_JAZZ.identifier), true);
      assert.equal(discovery.getDismissedIdentifiers().has(TRACK_METAL.identifier), false);
      const artistA = await artistService.getArtistProfile('Studio Ensemble');
      assert.equal(artistA.totalUserPlays, 1);

      // --- Verify Profile B Isolation ---
      activeProfileId = profileB.id;
      assert.deepEqual(
        plRepo.listSummaries().map((p) => p.id),
        [plB.id],
      );
      assert.equal(favRepo.isFavorited(TRACK_JAZZ.identifier), true);
      assert.equal(favRepo.isFavorited(TRACK_METAL.identifier), false);
      assert.equal(histRepo.getStats().totalPlays, 1);
      assert.equal(histRepo.getStats().totalDurationMs, 180_000);
      assert.ok(eqRepo.getByName('Warm Jazz'));
      assert.equal(eqRepo.getByName('Metal Punch'), null);
      assert.deepEqual(
        searchRepo.list().map((s) => s.query),
        ['late night jazz'],
      );
      assert.equal(sessRepo.get()?.currentTrack?.identifier, TRACK_JAZZ.identifier);
      assert.equal(sessRepo.get()?.positionMs, 95_000);
      assert.equal(profileRepo.getPreferences(profileB.id)?.theme, 'light');
      // Shared artist_cache must overlay Profile B's 0 personal plays (NOT Profile A's 1!)
      const artistB = await artistService.getArtistProfile('Studio Ensemble');
      assert.equal(artistB.totalUserPlays, 0);

      // --- Verify Profile C Cold Start (0 leaks from A or B) ---
      activeProfileId = profileC.id;
      assert.equal(plRepo.listSummaries().length, 0);
      assert.equal(favRepo.count(), 0);
      assert.equal(histRepo.getStats().totalPlays, 0);
      assert.equal(histRepo.listRecent().length, 0);
      assert.equal(searchRepo.list().length, 0);
      assert.equal(sessRepo.get(), null);
      const homeC = await discovery.getHomeDiscovery();
      assert.equal(homeC.dailyMix.tracks.length, 0);
      assert.equal(homeC.becauseYouListened, null);
      assert.equal(homeC.rediscover.length, 0);

      // --- Verify Delete Cascade & Last-Profile Guardrail ---
      profileRepo.delete(profileB.id);
      assert.equal(profileRepo.getById(profileB.id), null);
      const leakedFavs = client.sqlite
        .prepare<[string], { cnt: number }>('SELECT COUNT(*) AS cnt FROM favorites WHERE profile_id = ?')
        .get(profileB.id);
      assert.equal(leakedFavs?.cnt, 0);
      const leakedSess = client.sqlite
        .prepare<[string], { cnt: number }>('SELECT COUNT(*) AS cnt FROM session_state WHERE profile_id = ?')
        .get(profileB.id);
      assert.equal(leakedSess?.cnt, 0);

      // Delete remaining extra profiles until only 1 remains, then confirm guardrail blocks last delete
      profileRepo.delete(profileC.id);
      profileRepo.delete(profileA.id);
      assert.equal(profileRepo.count(), 1);
      assert.throws(() => profileRepo.delete(DEFAULT_PROFILE_ID), /last remaining profile/i);
    } finally {
      client.close();
    }
  });
});

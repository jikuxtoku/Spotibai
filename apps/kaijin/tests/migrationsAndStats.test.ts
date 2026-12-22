import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import type { Track } from '@kaijin-re-zero/shared';
import { createDbClient } from '../src/db/client.js';
import {
  getAppliedMigrationVersions,
  rollbackMigration,
  runMigrations,
} from '../src/db/migrations.js';
import { FavoritesRepository } from '../src/db/repositories/favoritesRepo.js';
import { HistoryRepository } from '../src/db/repositories/historyRepo.js';

const TRACK_YT: Track = {
  encoded: '',
  identifier: 'yt:dQw4w9WgXcQ',
  title: 'Never Gonna Give You Up',
  author: 'Rick Astley',
  durationMs: 240_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
  artworkUrl: null,
  source: 'ytmusic',
  localPath: null,
};

const TRACK_YT_LEGACY: Track = {
  ...TRACK_YT,
  identifier: 'dQw4w9WgXcQ',
  source: 'youtube',
};

const TRACK_SC: Track = {
  encoded: '',
  identifier: 'sc:987654321',
  title: 'Midnight Drive',
  author: 'Synth Artist',
  durationMs: 200_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://soundcloud.com/synth/midnight-drive',
  artworkUrl: null,
  source: 'soundcloud',
  localPath: null,
};

const TRACK_SP: Track = {
  encoded: '',
  identifier: 'sp:4cOdK2wGLETKBW3PvgPWqT',
  title: 'Discovery',
  author: 'Daft Punk',
  durationMs: 180_000,
  isStream: false,
  isSeekable: true,
  uri: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
  artworkUrl: null,
  source: 'spotify',
  isrc: 'GBARL9300135',
  localPath: null,
};

describe('SQLite Migrations (v1 & v2) & Multi-Source Accurate Listening Stats', () => {
  it('backs up v0 DB, runs v1 & v2 migrations, tracks 50% rule across yt:/sc:/sp:, and rolls back cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaijin-mig-test-'));
    const dbPath = path.join(tmpDir, 'kaijin.db');

    try {
      // 1. Seed a legacy v0 database (without listened_ms / counted_play / play_session_id / spotify_mirror_cache)
      const rawSqlite = new Database(dbPath);
      const schemaSql = fs.readFileSync(
        path.resolve(process.cwd(), 'apps/kaijin/src/db/schema.sql'),
        'utf8',
      );
      rawSqlite.exec(schemaSql);
      rawSqlite
        .prepare(
          `INSERT INTO listening_history
            (track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('legacy-1', 'enc-l1', 'Legacy Track 1', 'Legacy Artist', 210_000, 'youtube');
      rawSqlite
        .prepare(
          `INSERT INTO listening_history
            (track_identifier, track_encoded, title, author, duration_ms, source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('legacy-2', 'enc-l2', 'Legacy Track 2', 'Legacy Artist', 190_000, 'youtube');
      rawSqlite.close();

      // 2. Open via createDbClient -> runs pre-migration backup + Migration v1 + Migration v2
      const client = createDbClient(dbPath);
      const backupDir = path.join(tmpDir, 'backups');
      assert.equal(fs.existsSync(backupDir), true, 'Expected backups/ directory to be created');
      const backupFiles = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db'));
      assert.equal(backupFiles.length, 1, 'Expected exactly 1 pre-migration backup file');

      const applied = getAppliedMigrationVersions(client.sqlite);
      assert.equal(applied.has(1), true);
      assert.equal(applied.has(2), true);

      // Verify Migration v2 created spotify_mirror_cache table
      const mirrorTable = client.sqlite
        .prepare<[], { name: string }>(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='spotify_mirror_cache'`,
        )
        .get();
      assert.equal(mirrorTable?.name, 'spotify_mirror_cache');

      // 3. Verify legacy totals were archived into legacy_stats_backup
      const archived = client.sqlite
        .prepare<
          [],
          { legacy_row_count: number; legacy_total_duration_ms: number; legacy_unique_tracks: number }
        >('SELECT legacy_row_count, legacy_total_duration_ms, legacy_unique_tracks FROM legacy_stats_backup')
        .get();
      assert.deepEqual(archived, {
        legacy_row_count: 2,
        legacy_total_duration_ms: 400_000,
        legacy_unique_tracks: 2,
      });

      // 4. Verify inflated stats were reset to 0 while listRecent() still preserves legacy rows
      const historyRepo = new HistoryRepository(client);
      const initialStats = historyRepo.getStats();
      assert.equal(initialStats.totalPlays, 0);
      assert.equal(initialStats.totalDurationMs, 0);
      assert.equal(initialStats.uniqueTracks, 0);
      assert.equal(historyRepo.listRecent({ limit: 10 }).length, 2);

      // 5. Commit 1:23 (83,000 ms) of a 4:00 YT track -> 0 plays, 83,000 ms listened
      historyRepo.commitListeningSession({
        playSessionId: 'ps-yt-1',
        track: TRACK_YT,
        deltaListenedMs: 83_000,
        totalListenedMs: 83_000,
        countedPlay: false,
      });
      const midStats = historyRepo.getStats();
      assert.equal(midStats.totalDurationMs, 83_000);
      assert.equal(midStats.totalPlays, 0);
      assert.equal(midStats.uniqueTracks, 0);

      // 6. Idempotent follow-up flush for same playSessionId crossing 50% (125,000 ms)
      historyRepo.commitListeningSession({
        playSessionId: 'ps-yt-1',
        track: TRACK_YT,
        deltaListenedMs: 42_000,
        totalListenedMs: 125_000,
        countedPlay: true,
      });

      // Also commit a legacy bare 11-char YT ID play for the SAME video -> should count play #2,
      // but keep uniqueTracks at 1 for that YouTube video!
      historyRepo.commitListeningSession({
        playSessionId: 'ps-yt-legacy-2',
        track: TRACK_YT_LEGACY,
        deltaListenedMs: 130_000,
        totalListenedMs: 130_000,
        countedPlay: true,
      });

      // 7. Commit SoundCloud (`sc:`) & Spotify (`sp:`) tracks testing 50% rule across all sources
      historyRepo.commitListeningSession({
        playSessionId: 'ps-sc-under50',
        track: TRACK_SC,
        deltaListenedMs: 40_000,
        totalListenedMs: 40_000,
        countedPlay: false,
      });
      historyRepo.commitListeningSession({
        playSessionId: 'ps-sc-over50',
        track: TRACK_SC,
        deltaListenedMs: 110_000,
        totalListenedMs: 110_000,
        countedPlay: true,
      });
      historyRepo.commitListeningSession({
        playSessionId: 'ps-sp-over50',
        track: TRACK_SP,
        deltaListenedMs: 95_000,
        totalListenedMs: 95_000,
        countedPlay: true,
      });

      const multiStats = historyRepo.getStats();
      assert.equal(multiStats.totalDurationMs, 125_000 + 130_000 + 40_000 + 110_000 + 95_000);
      assert.equal(multiStats.totalPlays, 4);
      // yt:dQw4w9WgXcQ + dQw4w9WgXcQ collapse into 1 unique track, plus sc: and sp: = 3 unique tracks
      assert.equal(multiStats.uniqueTracks, 3);

      // Verify FavoritesRepository cross-matches legacy bare YouTube ID and canonical `yt:` ID
      const favRepo = new FavoritesRepository(client);
      favRepo.toggle(TRACK_YT_LEGACY);
      assert.equal(favRepo.isFavorited('yt:dQw4w9WgXcQ'), true);
      assert.equal(favRepo.isFavorited('dQw4w9WgXcQ'), true);
      const untoggled = favRepo.toggle(TRACK_YT);
      assert.equal(untoggled.isFavorited, false);
      assert.equal(favRepo.count(), 0);

      // 8. Test rollback v3 & v2 -> v1, verify spotify_mirror_cache dropped while v1 stays intact
      const rolledV2 = rollbackMigration(client.sqlite, 1);
      assert.deepEqual(rolledV2, [3, 2]);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(3), false);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(2), false);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(1), true);
      const mirrorAfterDown = client.sqlite
        .prepare<[], { name: string }>(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='spotify_mirror_cache'`,
        )
        .get();
      assert.equal(mirrorAfterDown, undefined);

      // 9. Rollback v1 -> v0 and re-apply [1, 2, 3] cleanly
      const rolledV1 = rollbackMigration(client.sqlite, 0);
      assert.deepEqual(rolledV1, [1]);
      assert.equal(getAppliedMigrationVersions(client.sqlite).size, 0);

      const reapplied = runMigrations(client.sqlite, dbPath);
      assert.deepEqual(reapplied.appliedVersions, [1, 2, 3]);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(1), true);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(2), true);
      assert.equal(getAppliedMigrationVersions(client.sqlite).has(3), true);

      client.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

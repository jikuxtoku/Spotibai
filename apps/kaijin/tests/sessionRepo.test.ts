import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PlaybackSessionSchema, type Track } from '@kaijin-re-zero/shared';
import { createDbClient } from '../src/db/client.js';
import { SessionRepository } from '../src/db/repositories/sessionRepo.js';

describe('SessionRepository stale isStream sanitization', () => {
  it('clears stale v2.0.1 isStream:true / isSeekable:false flags on restored tracks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-session-repo-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const client = createDbClient(dbPath);
    try {
      const repo = new SessionRepository(client);
      const staleTrack: Track = {
        encoded: '',
        identifier: 'yt:NKSqoIGYzGY',
        title: 'Machine Love',
        author: 'Jamie Paige',
        durationMs: 0,
        isStream: true,
        isSeekable: false,
        uri: 'https://music.youtube.com/watch?v=NKSqoIGYzGY',
        artworkUrl: null,
        source: 'ytmusic',
        localPath: null,
      };
      const session = PlaybackSessionSchema.parse({
        currentTrack: staleTrack,
        upcoming: [{ ...staleTrack, identifier: 'yt:qjEGMvJgv0E', title: 'Cadmium Colors' }],
        previous: [{ ...staleTrack, identifier: 'yt:Mp6xa6D-IOE', title: 'Buenos Dias' }],
        positionMs: 3180,
        loop: 'off',
        autoplay: true,
        volume: 80,
        eqPreset: 'Flat',
        eqBands: [],
        activeFilters: [],
        speedFx: {
          speed: 1,
          pitchSemitones: 0,
          linkSpeedToPitch: false,
          keepAcrossTracks: false,
          reverbEnabled: false,
        },
        updatedAt: new Date().toISOString(),
      });

      repo.save(session);
      const restored = repo.get();

      assert.ok(restored);
      assert.equal(restored.positionMs, 3180);
      assert.equal(restored.currentTrack?.isStream, false);
      assert.equal(restored.currentTrack?.isSeekable, true);
      assert.equal(restored.upcoming[0]?.isStream, false);
      assert.equal(restored.upcoming[0]?.isSeekable, true);
      assert.equal(restored.previous[0]?.isStream, false);
      assert.equal(restored.previous[0]?.isSeekable, true);
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

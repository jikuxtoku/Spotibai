import { and, eq } from 'drizzle-orm';
import { DEFAULT_PROFILE_ID, MAX_VOLUME, MIN_VOLUME } from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';
import { trackVolumes } from '../schema.js';

export class TrackVolumeRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  get(trackIdentifier: string): number | null {
    if (!trackIdentifier) return null;
    const pid = this.getActiveProfileId();
    const row = this.client.db
      .select({ volume: trackVolumes.volume })
      .from(trackVolumes)
      .where(
        and(
          eq(trackVolumes.profileId, pid),
          eq(trackVolumes.trackIdentifier, trackIdentifier),
        ),
      )
      .get();
    if (!row) return null;
    return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(row.volume)));
  }

  set(trackIdentifier: string, volume: number): void {
    if (!trackIdentifier) return;
    const pid = this.getActiveProfileId();
    const clamped = Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, Math.round(volume)));
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `INSERT INTO track_volumes (profile_id, track_identifier, volume, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(profile_id, track_identifier) DO UPDATE SET
           volume = excluded.volume,
           updated_at = excluded.updated_at`,
      )
      .run(pid, trackIdentifier, clamped, now);
  }

  delete(trackIdentifier: string): void {
    if (!trackIdentifier) return;
    const pid = this.getActiveProfileId();
    this.client.db
      .delete(trackVolumes)
      .where(
        and(
          eq(trackVolumes.profileId, pid),
          eq(trackVolumes.trackIdentifier, trackIdentifier),
        ),
      )
      .run();
  }
}

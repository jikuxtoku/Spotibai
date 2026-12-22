import {
  DEFAULT_PROFILE_ID,
  PlaybackSessionSchema,
  type PlaybackSession,
  type Track,
} from '@kaijin-re-zero/shared';
import type { DbClient } from '../client.js';

function sanitizeRestoredTrack(track: Track): Track {
  // Older builds saved durationMs===0 tracks as isStream:true / isSeekable:false.
  // Clear stale isStream flags on restored sessions so playback/seeking unlocks immediately
  // (true livestreams still resolve Infinity duration on the audio element).
  if (track.isStream && (track.durationMs > 0 || track.source !== 'youtube' || track.durationMs === 0)) {
    return { ...track, isStream: false, isSeekable: true };
  }
  if (!track.isStream && !track.isSeekable) {
    return { ...track, isSeekable: true };
  }
  return track;
}

export class SessionRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  get(profileId?: string): PlaybackSession | null {
    const pid = profileId ?? this.getActiveProfileId();
    const row = this.client.sqlite
      .prepare<[string], { payload_json: string }>(
        'SELECT payload_json FROM session_state WHERE profile_id = ? LIMIT 1',
      )
      .get(pid);
    if (!row) return null;
    try {
      const parsed = PlaybackSessionSchema.safeParse(JSON.parse(row.payload_json));
      if (!parsed.success) return null;
      return {
        ...parsed.data,
        currentTrack: parsed.data.currentTrack
          ? sanitizeRestoredTrack(parsed.data.currentTrack)
          : null,
        upcoming: parsed.data.upcoming.map(sanitizeRestoredTrack),
        previous: parsed.data.previous.map(sanitizeRestoredTrack),
      };
    } catch {
      return null;
    }
  }

  save(session: PlaybackSession, profileId?: string): void {
    const pid = profileId ?? this.getActiveProfileId();
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `
        INSERT INTO session_state (profile_id, payload_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(pid, JSON.stringify(session), now);
  }

  clear(profileId?: string): void {
    const pid = profileId ?? this.getActiveProfileId();
    this.client.sqlite.prepare('DELETE FROM session_state WHERE profile_id = ?').run(pid);
  }
}

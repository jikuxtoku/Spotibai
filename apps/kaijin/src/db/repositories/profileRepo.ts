import crypto from 'node:crypto';
import {
  DEFAULT_PROFILE_ID,
  PROFILE_AVATAR_COLORS,
  ProfilePreferencesSchema,
  createDefaultProfilePreferences,
  type Profile,
  type ProfilePreferences,
  type ProfileSummaryCounts,
} from '@kaijin-re-zero/shared';
import { badRequest, notFound } from '../../utils/errors.js';
import type { DbClient } from '../client.js';

interface RawProfileRow {
  id: string;
  name: string;
  avatar_path: string | null;
  avatar_color: string;
  created_at: string;
  last_used_at: string;
}

const VALID_HEX_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeAvatarColor(raw?: string | null): string {
  if (typeof raw === 'string' && VALID_HEX_RE.test(raw.trim())) {
    return raw.trim();
  }
  return PROFILE_AVATAR_COLORS[0];
}

function normalizeProfileName(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw badRequest('Profile name cannot be empty', 'INVALID_PROFILE_NAME');
  }
  if (trimmed.length > 32) {
    throw badRequest('Profile name must be 32 characters or fewer', 'INVALID_PROFILE_NAME');
  }
  return trimmed;
}

export class ProfileRepository {
  constructor(private readonly client: DbClient) {}

  count(): number {
    const row = this.client.sqlite
      .prepare<[], { cnt: number }>('SELECT COUNT(*) AS cnt FROM profiles')
      .get();
    return Number(row?.cnt ?? 0);
  }

  getSummaryCounts(profileId: string): ProfileSummaryCounts {
    const histRow = this.client.sqlite
      .prepare<[string], { total_plays: number; total_duration_ms: number }>(
        `SELECT
          SUM(CASE WHEN counted_play = 1 THEN 1 ELSE 0 END) AS total_plays,
          COALESCE(SUM(listened_ms), 0) AS total_duration_ms
         FROM listening_history
         WHERE profile_id = ?`,
      )
      .get(profileId);
    const favRow = this.client.sqlite
      .prepare<[string], { cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM favorites WHERE profile_id = ?',
      )
      .get(profileId);
    const plRow = this.client.sqlite
      .prepare<[string], { cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM playlists WHERE profile_id = ?',
      )
      .get(profileId);

    return {
      playlistsCount: Number(plRow?.cnt ?? 0),
      favoritesCount: Number(favRow?.cnt ?? 0),
      totalPlays: Number(histRow?.total_plays ?? 0),
      totalDurationMs: Number(histRow?.total_duration_ms ?? 0),
    };
  }

  private mapRow(row: RawProfileRow): Profile {
    return {
      id: row.id,
      name: row.name,
      avatarPath: row.avatar_path,
      avatarColor: normalizeAvatarColor(row.avatar_color),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      stats: this.getSummaryCounts(row.id),
    };
  }

  list(): Profile[] {
    const rows = this.client.sqlite
      .prepare<[], RawProfileRow>(
        `SELECT id, name, avatar_path, avatar_color, created_at, last_used_at
         FROM profiles
         ORDER BY last_used_at DESC, created_at ASC`,
      )
      .all();
    return rows.map((r) => this.mapRow(r));
  }

  getById(id: string): Profile | null {
    const row = this.client.sqlite
      .prepare<[string], RawProfileRow>(
        `SELECT id, name, avatar_path, avatar_color, created_at, last_used_at
         FROM profiles
         WHERE id = ?
         LIMIT 1`,
      )
      .get(id);
    return row ? this.mapRow(row) : null;
  }

  getActiveProfileId(): string {
    const setting = this.client.sqlite
      .prepare<[], { value: string }>(
        `SELECT value FROM app_settings WHERE key = 'active_profile_id' LIMIT 1`,
      )
      .get();
    if (setting?.value) {
      const exists = this.client.sqlite
        .prepare<[string], { id: string }>('SELECT id FROM profiles WHERE id = ? LIMIT 1')
        .get(setting.value);
      if (exists) return exists.id;
    }

    const first = this.client.sqlite
      .prepare<[], { id: string }>(
        'SELECT id FROM profiles ORDER BY last_used_at DESC, created_at ASC LIMIT 1',
      )
      .get();
    if (first) {
      this.setActiveProfileId(first.id);
      return first.id;
    }

    // Safety fallback: ensure default profile exists
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `INSERT OR IGNORE INTO profiles (id, name, avatar_path, avatar_color, created_at, last_used_at)
         VALUES (?, 'Default', NULL, ?, ?, ?)`,
      )
      .run(DEFAULT_PROFILE_ID, PROFILE_AVATAR_COLORS[0], now, now);
    this.setActiveProfileId(DEFAULT_PROFILE_ID);
    return DEFAULT_PROFILE_ID;
  }

  setActiveProfileId(profileId: string): Profile {
    const profile = this.getById(profileId);
    if (!profile) {
      throw notFound(`Profile "${profileId}" not found`, 'PROFILE_NOT_FOUND');
    }
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('active_profile_id', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(profileId, now);
    this.touchLastUsed(profileId, now);
    return this.getById(profileId) ?? profile;
  }

  touchLastUsed(profileId: string, now = new Date().toISOString()): void {
    this.client.sqlite
      .prepare('UPDATE profiles SET last_used_at = ? WHERE id = ?')
      .run(now, profileId);
  }

  create(input: {
    id?: string;
    name: string;
    avatarPath?: string | null;
    avatarColor?: string | null;
    initialPreferences?: ProfilePreferences;
  }): Profile {
    const cleanName = normalizeProfileName(input.name);
    const id = input.id?.trim() || crypto.randomUUID();
    const color = normalizeAvatarColor(input.avatarColor);
    const avatarPath = input.avatarPath?.trim() || null;
    const now = new Date().toISOString();
    const initialPrefs = input.initialPreferences ?? createDefaultProfilePreferences();

    this.client.sqlite.transaction(() => {
      this.client.sqlite
        .prepare(
          `INSERT INTO profiles (id, name, avatar_path, avatar_color, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, cleanName, avatarPath, color, now, now);

      this.client.sqlite
        .prepare(
          `INSERT OR REPLACE INTO profile_preferences (profile_id, payload_json, updated_at)
           VALUES (?, ?, ?)`,
        )
        .run(id, JSON.stringify(initialPrefs), now);
    })();

    return this.getById(id)!;
  }

  update(
    id: string,
    patch: { name?: string; avatarPath?: string | null; avatarColor?: string },
  ): Profile | null {
    const current = this.getById(id);
    if (!current) return null;

    const nextName = patch.name !== undefined ? normalizeProfileName(patch.name) : current.name;
    const nextColor =
      patch.avatarColor !== undefined
        ? normalizeAvatarColor(patch.avatarColor)
        : current.avatarColor;
    const nextAvatarPath =
      patch.avatarPath !== undefined ? patch.avatarPath?.trim() || null : current.avatarPath;

    this.client.sqlite
      .prepare(
        `UPDATE profiles
         SET name = ?, avatar_path = ?, avatar_color = ?
         WHERE id = ?`,
      )
      .run(nextName, nextAvatarPath, nextColor, id);

    return this.getById(id);
  }

  delete(id: string): {
    deleted: boolean;
    avatarPath: string | null;
    deletedWasActive: boolean;
    nextActiveProfileId: string;
  } {
    const existing = this.getById(id);
    if (!existing) {
      throw notFound(`Profile "${id}" not found`, 'PROFILE_NOT_FOUND');
    }
    if (this.count() <= 1) {
      throw badRequest(
        'Cannot delete the last remaining profile.',
        'LAST_PROFILE_PROTECTED',
      );
    }

    const activeBefore = this.getActiveProfileId();
    const deletedWasActive = activeBefore === id;

    this.client.sqlite.prepare('DELETE FROM profiles WHERE id = ?').run(id);

    let nextActiveProfileId = activeBefore;
    if (deletedWasActive) {
      const next = this.client.sqlite
        .prepare<[], { id: string }>(
          'SELECT id FROM profiles ORDER BY last_used_at DESC, created_at ASC LIMIT 1',
        )
        .get();
      if (next) {
        nextActiveProfileId = next.id;
        const now = new Date().toISOString();
        this.client.sqlite
          .prepare(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('active_profile_id', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(nextActiveProfileId, now);
      }
    }

    return {
      deleted: true,
      avatarPath: existing.avatarPath,
      deletedWasActive,
      nextActiveProfileId,
    };
  }

  getPreferences(profileId: string): ProfilePreferences | null {
    const row = this.client.sqlite
      .prepare<[string], { payload_json: string }>(
        'SELECT payload_json FROM profile_preferences WHERE profile_id = ? LIMIT 1',
      )
      .get(profileId);
    if (!row) return null;
    try {
      const parsed = ProfilePreferencesSchema.safeParse(JSON.parse(row.payload_json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  savePreferences(profileId: string, prefs: ProfilePreferences): ProfilePreferences {
    const validated = ProfilePreferencesSchema.parse(prefs);
    const now = new Date().toISOString();
    this.client.sqlite
      .prepare(
        `INSERT INTO profile_preferences (profile_id, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(profileId, JSON.stringify(validated), now);
    return validated;
  }
}

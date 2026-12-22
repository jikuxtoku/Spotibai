import {
  BUILTIN_EQ_PRESET_NAMES,
  EQ_PRESETS,
} from '@kaijin-re-zero/shared';
import type { KaijinConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import type { DbClient } from './client.js';
import { appSettings } from './schema.js';

const log = createLogger('db:seed');

export function seedDatabase(client: DbClient, config: KaijinConfig): void {
  const now = new Date().toISOString();

  client.sqlite.transaction(() => {
    const validBuiltins = new Set<string>(BUILTIN_EQ_PRESET_NAMES);
    const existingBuiltins = client.sqlite
      .prepare<[], { name: string }>('SELECT name FROM eq_presets WHERE is_builtin = 1')
      .all();
    for (const row of existingBuiltins) {
      if (!validBuiltins.has(row.name.toLowerCase())) {
        client.sqlite
          .prepare('DELETE FROM eq_presets WHERE name = ? AND is_builtin = 1')
          .run(row.name);
      }
    }

    for (const presetName of BUILTIN_EQ_PRESET_NAMES) {
      const bandsJson = JSON.stringify(EQ_PRESETS[presetName]);
      const id = `builtin:${presetName.toLowerCase()}`;
      client.sqlite
        .prepare(
          `INSERT INTO eq_presets (id, profile_id, name, bands_json, is_builtin, updated_at)
           VALUES (?, NULL, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             bands_json = excluded.bands_json,
             is_builtin = 1,
             updated_at = excluded.updated_at`,
        )
        .run(id, presetName, bandsJson, now);
    }

    const defaultAppSettings: Array<[string, string]> = [
      ['schema_version', '1'],
      ['music_dir', config.musicDir],
      ['default_volume', String(config.defaultVolume)],
    ];

    for (const [key, value] of defaultAppSettings) {
      client.db
        .insert(appSettings)
        .values({ key, value, updatedAt: now })
        .onConflictDoNothing({ target: appSettings.key })
        .run();
    }
  })();

  log.debug(
    `Seeded ${BUILTIN_EQ_PRESET_NAMES.length} built-in EQ presets and default app_settings`,
  );
}

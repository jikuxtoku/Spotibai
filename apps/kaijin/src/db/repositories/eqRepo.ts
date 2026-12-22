import {
  BUILTIN_EQ_PRESET_NAMES,
  DEFAULT_PROFILE_ID,
  EQ_BAND_COUNT,
  EQ_GAIN_MAX,
  EQ_GAIN_MIN,
  createFlatEqBands,
  resolveEqPresetAlias,
  type EqPresetRecord,
  type EqualizerBand,
} from '@kaijin-re-zero/shared';
import { badRequest, forbidden } from '../../utils/errors.js';
import type { DbClient } from '../client.js';

const BUILTIN_SET = new Set<string>(BUILTIN_EQ_PRESET_NAMES);

export function normalizeEqBands(bands: EqualizerBand[]): EqualizerBand[] {
  const result = createFlatEqBands();
  for (const item of bands) {
    const band = Math.round(item.band);
    if (band >= 0 && band < EQ_BAND_COUNT) {
      const clampedGain = Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, Number(item.gain) || 0));
      result[band] = {
        band,
        gain: Math.round(clampedGain * 1000) / 1000,
      };
    }
  }
  return result;
}

function parseBandsJson(raw: string): EqualizerBand[] {
  try {
    const parsed = JSON.parse(raw) as EqualizerBand[];
    if (Array.isArray(parsed)) {
      return normalizeEqBands(parsed);
    }
  } catch {
    // Fallback to flat bands if corrupted
  }
  return createFlatEqBands();
}

export class EqRepository {
  constructor(
    private readonly client: DbClient,
    private readonly getActiveProfileId: () => string = () => DEFAULT_PROFILE_ID,
  ) {}

  list(): EqPresetRecord[] {
    const pid = this.getActiveProfileId();
    const rows = this.client.sqlite
      .prepare<[string], { name: string; bands_json: string; is_builtin: number }>(
        `SELECT name, bands_json, is_builtin
         FROM eq_presets
         WHERE is_builtin = 1 OR profile_id = ?`,
      )
      .all(pid);

    const mapped: EqPresetRecord[] = rows.map((row) => ({
      name: row.name,
      isBuiltin: row.is_builtin === 1,
      bands: parseBandsJson(row.bands_json),
    }));

    const builtinOrder = new Map<string, number>(
      BUILTIN_EQ_PRESET_NAMES.map((name, idx) => [name, idx]),
    );

    mapped.sort((a, b) => {
      if (a.isBuiltin && b.isBuiltin) {
        return (
          (builtinOrder.get(a.name.toLowerCase()) ?? 99) -
          (builtinOrder.get(b.name.toLowerCase()) ?? 99)
        );
      }
      if (a.isBuiltin) return -1;
      if (b.isBuiltin) return 1;
      return a.name.localeCompare(b.name);
    });

    return mapped;
  }

  getByName(name: string): EqPresetRecord | null {
    const pid = this.getActiveProfileId();
    const canonical = resolveEqPresetAlias(name);
    const row = this.client.sqlite
      .prepare<
        [string, string, string],
        { name: string; bands_json: string; is_builtin: number }
      >(
        `SELECT name, bands_json, is_builtin
         FROM eq_presets
         WHERE (is_builtin = 1 OR profile_id = ?)
           AND (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE)
         ORDER BY is_builtin DESC
         LIMIT 1`,
      )
      .get(pid, name.trim(), canonical);

    if (!row) return null;
    return {
      name: row.name,
      isBuiltin: row.is_builtin === 1,
      bands: parseBandsJson(row.bands_json),
    };
  }

  save(name: string, bands: EqualizerBand[]): EqPresetRecord {
    const pid = this.getActiveProfileId();
    const cleanName = name.trim();
    if (!cleanName) {
      throw badRequest('Preset name cannot be empty', 'INVALID_PRESET_NAME');
    }
    if (BUILTIN_SET.has(cleanName.toLowerCase())) {
      throw forbidden(
        `Cannot overwrite built-in EQ preset "${cleanName}"`,
        'BUILTIN_PRESET_PROTECTED',
      );
    }

    const id = `${pid}:${cleanName.toLowerCase()}`;
    const normalized = normalizeEqBands(bands);
    const now = new Date().toISOString();

    this.client.sqlite
      .prepare(
        `
        INSERT INTO eq_presets (id, profile_id, name, bands_json, is_builtin, updated_at)
        VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          bands_json = excluded.bands_json,
          updated_at = excluded.updated_at
        WHERE eq_presets.is_builtin = 0
      `,
      )
      .run(id, pid, cleanName, JSON.stringify(normalized), now);

    return {
      name: cleanName,
      isBuiltin: false,
      bands: normalized,
    };
  }

  delete(name: string): boolean {
    const pid = this.getActiveProfileId();
    const existing = this.getByName(name);
    if (!existing) return false;
    if (existing.isBuiltin) {
      throw forbidden(
        `Cannot delete built-in EQ preset "${existing.name}"`,
        'BUILTIN_PRESET_PROTECTED',
      );
    }

    const res = this.client.sqlite
      .prepare(
        `DELETE FROM eq_presets WHERE profile_id = ? AND name = ? COLLATE NOCASE AND is_builtin = 0`,
      )
      .run(pid, name.trim());
    return res.changes > 0;
  }
}

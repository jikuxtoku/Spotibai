import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_VOLUME,
  LOCAL_AUDIO_EXTS,
  MAX_VOLUME,
  MIN_VOLUME,
} from '@kaijin-re-zero/shared';

const LOCAL_AUDIO_EXT_SET = new Set<string>(LOCAL_AUDIO_EXTS);

function directoryHasAudioFiles(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (directoryHasAudioFiles(full)) return true;
      } else if (entry.isFile()) {
        if (LOCAL_AUDIO_EXT_SET.has(path.extname(entry.name).toLowerCase())) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

const resolvedDirname =
  typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

/** Root directory of the monorepo (or packaged app directory). */
export const REPO_ROOT = path.resolve(resolvedDirname, '../../..');

const RawEnvSchema = z.object({
  BRIDGE_HOST: z.string().trim().min(1).optional().default(DEFAULT_BRIDGE_HOST),
  BRIDGE_PORT: z.coerce.number().int().min(0).max(65535).optional().default(DEFAULT_BRIDGE_PORT),
  BRIDGE_TOKEN: z.string().optional().default(''),

  MUSIC_DIR: z.string().trim().min(1).optional(),
  SPOTIBAI_CACHE_DIR: z.string().trim().min(1).optional(),
  DB_PATH: z.string().trim().min(1).optional().default('./data/kaijin.db'),
  DEFAULT_VOLUME: z.coerce
    .number()
    .int()
    .min(MIN_VOLUME)
    .max(MAX_VOLUME)
    .optional()
    .default(DEFAULT_VOLUME),
  YTDLP_PATH: z.string().trim().min(1).optional(),
  SPOTIFY_CLIENT_ID: z.string().trim().min(1).optional(),
  SPOTIFY_CLIENT_SECRET: z.string().trim().min(1).optional(),
});

export interface KaijinConfig {
  repoRoot: string;
  version: string;

  bridgeHost: string;
  bridgePort: number;
  bridgeToken: string;
  bridgeTokenGenerated: boolean;

  userDataDir: string;
  resourcesDir: string;
  ytDlpPath?: string;
  spotifyClientId?: string;
  spotifyClientSecret?: string;

  musicDir: string;
  cacheDir: string;
  dbPath: string;
  defaultVolume: number;
}

export type KaijinConfigOverrides = Partial<
  Omit<KaijinConfig, 'repoRoot' | 'version' | 'bridgeTokenGenerated'>
>;

function resolvePathFromRoot(inputPath: string, repoRoot: string): string {
  if (inputPath === ':memory:') return inputPath;
  return path.isAbsolute(inputPath) ? inputPath : path.resolve(repoRoot, inputPath);
}

export function loadConfig(overrides: KaijinConfigOverrides = {}): KaijinConfig {
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }

  const sanitizedEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    'BRIDGE_HOST',
    'BRIDGE_PORT',
    'MUSIC_DIR',
    'SPOTIBAI_CACHE_DIR',
    'DB_PATH',
    'DEFAULT_VOLUME',
    'YTDLP_PATH',
    'SPOTIFY_CLIENT_ID',
    'SPOTIFY_CLIENT_SECRET',
  ]) {
    if (sanitizedEnv[key] !== undefined && sanitizedEnv[key]?.trim() === '') {
      delete sanitizedEnv[key];
    }
  }

  const parsed = RawEnvSchema.parse(sanitizedEnv);

  const rawBridgeToken = (overrides.bridgeToken ?? parsed.BRIDGE_TOKEN).trim();
  const bridgeTokenGenerated = rawBridgeToken.length === 0;
  const bridgeToken = bridgeTokenGenerated
    ? crypto.randomBytes(32).toString('hex')
    : rawBridgeToken;

  const defaultMusicDir =
    process.env.DEFAULT_MUSIC_DIR?.trim() || path.join(os.homedir(), 'Music');
  let envMusicDir = parsed.MUSIC_DIR;
  if (envMusicDir) {
    const resolvedEnvMusicDir = resolvePathFromRoot(envMusicDir, REPO_ROOT);
    const legacyScratchMusicDir = path.resolve(REPO_ROOT, 'music');
    if (
      resolvedEnvMusicDir.toLowerCase() === legacyScratchMusicDir.toLowerCase() &&
      !directoryHasAudioFiles(resolvedEnvMusicDir)
    ) {
      envMusicDir = undefined;
    }
  }

  const musicDirRaw = overrides.musicDir ?? envMusicDir ?? defaultMusicDir;
  const dbPathRaw = overrides.dbPath ?? parsed.DB_PATH;
  const resolvedDbPath = resolvePathFromRoot(dbPathRaw, REPO_ROOT);

  const defaultUserDataDir =
    resolvedDbPath !== ':memory:'
      ? path.dirname(resolvedDbPath)
      : path.resolve(REPO_ROOT, 'data');
  const userDataDir = overrides.userDataDir
    ? resolvePathFromRoot(overrides.userDataDir, REPO_ROOT)
    : defaultUserDataDir;

  const cacheDirRaw =
    overrides.cacheDir ??
    parsed.SPOTIBAI_CACHE_DIR ??
    (overrides.userDataDir ? path.join(userDataDir, 'media-cache') : './data/media-cache');

  const electronResources =
    typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === 'string' &&
    fs.existsSync((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath!)
      ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath!
      : REPO_ROOT;

  const resourcesDir = overrides.resourcesDir
    ? resolvePathFromRoot(overrides.resourcesDir, REPO_ROOT)
    : electronResources;

  return {
    repoRoot: REPO_ROOT,
    version: '2.1.0',

    bridgeHost: overrides.bridgeHost ?? parsed.BRIDGE_HOST,
    bridgePort: overrides.bridgePort ?? parsed.BRIDGE_PORT,
    bridgeToken,
    bridgeTokenGenerated,

    userDataDir,
    resourcesDir,
    ...(overrides.ytDlpPath ?? parsed.YTDLP_PATH
      ? { ytDlpPath: overrides.ytDlpPath ?? parsed.YTDLP_PATH }
      : {}),
    ...(overrides.spotifyClientId ?? parsed.SPOTIFY_CLIENT_ID
      ? { spotifyClientId: overrides.spotifyClientId ?? parsed.SPOTIFY_CLIENT_ID }
      : {}),
    ...(overrides.spotifyClientSecret ?? parsed.SPOTIFY_CLIENT_SECRET
      ? { spotifyClientSecret: overrides.spotifyClientSecret ?? parsed.SPOTIFY_CLIENT_SECRET }
      : {}),

    musicDir: resolvePathFromRoot(musicDirRaw, REPO_ROOT),
    cacheDir: resolvePathFromRoot(cacheDirRaw, REPO_ROOT),
    dbPath: resolvedDbPath,
    defaultVolume: overrides.defaultVolume ?? parsed.DEFAULT_VOLUME,
  };
}

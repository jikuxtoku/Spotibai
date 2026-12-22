import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOCAL_AUDIO_EXTS } from '@kaijin-re-zero/shared';

// Ensure InnerTube IP signing and googlevideo fetches consistently use IPv4
dns.setDefaultResultOrder('ipv4first');

import { AudioSourceService } from './audio/audioSourceService.js';
import { KaijinFilterManager } from './audio/filterManager.js';
import { PlayerController } from './audio/playerController.js';
import { YtDlpManager } from './audio/ytDlpManager.js';
import { SoundCloudProvider } from './audio/providers/soundcloudProvider.js';
import { SpotifyProvider } from './audio/providers/spotifyProvider.js';
import { YoutubeProvider } from './audio/providers/youtubeProvider.js';
import { KaijinBridgeServer } from './bridge/server.js';
import {
  loadConfig,
  type KaijinConfig,
  type KaijinConfigOverrides,
} from './config.js';
import { createDbClient, type DbClient } from './db/client.js';
import { CacheRepository } from './db/repositories/cacheRepo.js';
import { EqRepository } from './db/repositories/eqRepo.js';
import { FavoritesRepository } from './db/repositories/favoritesRepo.js';
import { HistoryRepository } from './db/repositories/historyRepo.js';
import { PlaylistsRepository } from './db/repositories/playlistsRepo.js';
import { ProfileRepository } from './db/repositories/profileRepo.js';
import { SearchHistoryRepository } from './db/repositories/searchHistoryRepo.js';
import { SessionRepository } from './db/repositories/sessionRepo.js';
import { SettingsRepository } from './db/repositories/settingsRepo.js';
import { seedDatabase } from './db/seed.js';
import { ArtistProfileService } from './services/artistProfileService.js';
import { DiagnosticsService } from './services/diagnosticsService.js';
import { DiscoveryService } from './services/discoveryService.js';
import { LanRemoteService } from './services/lanRemoteService.js';
import { LocalMusicService } from './services/localMusicService.js';
import { LyricsService } from './services/lyricsService.js';
import { MediaCacheService } from './services/mediaCacheService.js';
import { createLogger } from './utils/logger.js';
import { acquireProcessLock, releaseProcessLock } from './utils/processLock.js';

export {
  AudioSourceService,
  YtDlpManager,
  YoutubeProvider,
  SoundCloudProvider,
  SpotifyProvider,
  loadConfig,
  type KaijinConfig,
  type KaijinConfigOverrides,
};

const log = createLogger('bootstrap');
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

export interface KaijinRuntime {
  config: KaijinConfig;
  dbClient: DbClient;
  profileRepo: ProfileRepository;
  searchHistoryRepo: SearchHistoryRepository;
  getActiveProfileId(): string;
  setActiveProfile(profileId: string): {
    profile: ReturnType<ProfileRepository['getById']>;
    activeProfileId: string;
  };
  audioSourceService: AudioSourceService;
  controller: PlayerController;
  bridgeServer: KaijinBridgeServer;
  localMusicService: LocalMusicService;
  lyricsService: LyricsService;
  mediaCacheService: MediaCacheService;
  discoveryService: DiscoveryService;
  artistProfileService: ArtistProfileService;
  diagnosticsService: DiagnosticsService;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export function createKaijinRuntime(
  overrides: KaijinConfigOverrides = {},
): KaijinRuntime {
  const config = loadConfig(overrides);

  if (config.bridgeTokenGenerated) {
    log.warn(
      'BRIDGE_TOKEN is not set in .env — generated an ephemeral token for this session.',
    );
  }

  // 1. SQLite + Drizzle + Migrations (v1 + v2 + v3) + Seed
  const dbClient = createDbClient(config.dbPath);
  seedDatabase(dbClient, config);

  const profileRepo = new ProfileRepository(dbClient);
  let activeProfileId = profileRepo.getActiveProfileId();
  const getActiveProfileId = () => activeProfileId;

  const historyRepo = new HistoryRepository(dbClient, getActiveProfileId);
  const favoritesRepo = new FavoritesRepository(dbClient, getActiveProfileId);
  const playlistsRepo = new PlaylistsRepository(dbClient, getActiveProfileId);
  const eqRepo = new EqRepository(dbClient, getActiveProfileId);
  const settingsRepo = new SettingsRepository(dbClient);
  const cacheRepo = new CacheRepository(dbClient);
  const sessionRepo = new SessionRepository(dbClient, getActiveProfileId);
  const searchHistoryRepo = new SearchHistoryRepository(dbClient, getActiveProfileId);

  const persistedMusicDir =
    overrides.musicDir === undefined ? settingsRepo.getAppSetting('music_dir') : null;
  const legacyScratchMusicDir = path.resolve(config.repoRoot, 'music');
  let effectiveMusicDir = config.musicDir;
  if (persistedMusicDir) {
    const isLegacyScratch =
      path.resolve(persistedMusicDir).toLowerCase() === legacyScratchMusicDir.toLowerCase();
    if (isLegacyScratch && !directoryHasAudioFiles(persistedMusicDir)) {
      log.info(
        `Migrating empty legacy music_dir (${persistedMusicDir}) to ${config.musicDir}`,
      );
      settingsRepo.setAppSetting('music_dir', config.musicDir);
      effectiveMusicDir = config.musicDir;
    } else {
      effectiveMusicDir = persistedMusicDir;
    }
  }

  // 2. Services & Multi-Source In-Process Audio Engine
  const localMusicService = new LocalMusicService(effectiveMusicDir);
  const lyricsService = new LyricsService(cacheRepo);
  const mediaCacheService = new MediaCacheService(config.cacheDir, settingsRepo);

  const ytDlpManager = new YtDlpManager({
    userDataDir: config.userDataDir,
    resourcesDir: config.resourcesDir,
    repoRoot: config.repoRoot,
    envPathOverride: config.ytDlpPath,
  });

  const youtubeProvider = new YoutubeProvider({
    cacheDir:
      config.dbPath === ':memory:'
        ? undefined
        : path.join(config.userDataDir, 'cache', 'innertube'),
  });

  const soundcloudProvider = new SoundCloudProvider({
    cacheFilePath:
      config.dbPath === ':memory:'
        ? undefined
        : path.join(config.userDataDir, 'cache', 'soundcloud-client.json'),
    ytDlpManager,
  });

  const spotifyProvider = new SpotifyProvider({
    dbClient,
    settingsRepo,
    envClientId: config.spotifyClientId,
    envClientSecret: config.spotifyClientSecret,
  });

  const audioSourceService = new AudioSourceService({
    userDataDir: config.userDataDir,
    resourcesDir: config.resourcesDir,
    repoRoot: config.repoRoot,
    dbClient,
    settingsRepo,
    localMusicService,
    ytDlpManager,
    youtubeProvider,
    soundcloudProvider,
    spotifyProvider,
  });

  const filterManager = new KaijinFilterManager(settingsRepo, eqRepo);

  const controller = new PlayerController({
    config,
    audioSourceService,
    filterManager,
    historyRepo,
    favoritesRepo,
    playlistsRepo,
    eqRepo,
    settingsRepo,
    localMusicService,
    cacheRepo,
  });

  const discoveryService = new DiscoveryService(
    dbClient,
    controller,
    historyRepo,
    favoritesRepo,
    audioSourceService,
    getActiveProfileId,
  );
  const artistProfileService = new ArtistProfileService(
    dbClient,
    localMusicService,
    audioSourceService,
    getActiveProfileId,
  );
  const diagnosticsService = new DiagnosticsService(controller, cacheRepo);
  const lanRemoteService = new LanRemoteService(config, controller, discoveryService);
  controller.setLanRemoteToggleHandler(async (enabled) => {
    await lanRemoteService.setEnabled(enabled);
  });

  const setActiveProfile = (profileId: string) => {
    const activated = profileRepo.setActiveProfileId(profileId);
    activeProfileId = activated.id;
    controller.resetForProfileSwitch();
    return {
      profile: activated,
      activeProfileId,
    };
  };

  // 3. Local Authenticated Bridge (Fastify + Socket.io)
  const bridgeServer = new KaijinBridgeServer({
    config,
    controller,
    audioSourceService,
    historyRepo,
    favoritesRepo,
    playlistsRepo,
    eqRepo,
    cacheRepo,
    sessionRepo,
    profileRepo,
    searchHistoryRepo,
    getActiveProfileId,
    setActiveProfile,
    localMusicService,
    lyricsService,
    mediaCacheService,
    discoveryService,
    artistProfileService,
    diagnosticsService,
    lanRemoteService,
  });

  const lockPath =
    config.dbPath === ':memory:'
      ? null
      : path.join(path.dirname(config.dbPath), 'kaijin.lock');
  let lockAcquired = false;
  let stopped = false;

  return {
    config,
    dbClient,
    profileRepo,
    searchHistoryRepo,
    getActiveProfileId,
    setActiveProfile,
    audioSourceService,
    controller,
    bridgeServer,
    localMusicService,
    lyricsService,
    mediaCacheService,
    discoveryService,
    artistProfileService,
    diagnosticsService,

    async start() {
      if (lockPath) {
        acquireProcessLock(lockPath);
        lockAcquired = true;
      }
      // Run local music scan, multi-source audio engine init, and HTTP proxy bind in parallel
      const [, , address] = await Promise.all([
        localMusicService.rescan(),
        audioSourceService.init(3500),
        bridgeServer.start(),
      ]);
      audioSourceService.setProxyPort(address.port);
      return address;
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      log.info('Shutting down Spotibai audio engine...');
      audioSourceService.shutdown();
      controller.shutdown();
      await lanRemoteService.shutdown();
      await bridgeServer.close();
      dbClient.close();
      if (lockAcquired && lockPath) {
        releaseProcessLock(lockPath);
        lockAcquired = false;
      }
      log.info('Spotibai audio engine shutdown complete');
    },
  };
}

function isDirectEntrypoint(): boolean {
  // Never auto-start a duplicate bundled Kaijin runtime inside Electron main process
  if (Boolean(process.versions?.electron) && process.env.ELECTRON_RUN_AS_NODE !== '1') {
    return false;
  }
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    return true;
  }
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return Boolean(import.meta?.url && import.meta.url === pathToFileURL(path.resolve(entry)).href);
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  const runtime = createKaijinRuntime();

  const handleSignal = (signal: string) => {
    log.info(`Received ${signal}`);
    void runtime
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        log.error('Error during shutdown:', err);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  runtime
    .start()
    .then(({ host, port }) => {
      const status = runtime.audioSourceService.getStatus();
      log.info(
        `Spotibai audio engine ready | Bridge: http://${host}:${port} | State: ${status.state} | yt-dlp: ${status.ytDlpVersion ?? status.ytDlpSource}`,
      );
    })
    .catch((err) => {
      log.error('Fatal audio engine startup error:', err);
      void runtime.stop().finally(() => process.exit(1));
    });
}

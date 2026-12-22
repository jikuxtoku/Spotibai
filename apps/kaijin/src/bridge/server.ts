import type { AddressInfo } from 'node:net';
import cors from '@fastify/cors';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { AudioSourceService } from '../audio/audioSourceService.js';
import type { PlayerController } from '../audio/playerController.js';
import type { KaijinConfig } from '../config.js';
import type { CacheRepository } from '../db/repositories/cacheRepo.js';
import type { EqRepository } from '../db/repositories/eqRepo.js';
import type { FavoritesRepository } from '../db/repositories/favoritesRepo.js';
import type { HistoryRepository } from '../db/repositories/historyRepo.js';
import type { PlaylistsRepository } from '../db/repositories/playlistsRepo.js';
import type { ProfileRepository } from '../db/repositories/profileRepo.js';
import type { SearchHistoryRepository } from '../db/repositories/searchHistoryRepo.js';
import type { SessionRepository } from '../db/repositories/sessionRepo.js';
import type { ArtistProfileService } from '../services/artistProfileService.js';
import type { DiagnosticsService } from '../services/diagnosticsService.js';
import type { DiscoveryService } from '../services/discoveryService.js';
import type { LanRemoteService } from '../services/lanRemoteService.js';
import type { LocalMusicService } from '../services/localMusicService.js';
import type { LyricsService } from '../services/lyricsService.js';
import type { MediaCacheService } from '../services/mediaCacheService.js';
import { isAppError } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { createAuthPreHandler, isAllowedLocalOrigin } from './auth.js';
import { registerAudioStreamRoutes } from './routes/audioStream.js';
import { registerCacheRoutes } from './routes/cache.js';
import { registerDiagnosticsRoutes } from './routes/diagnostics.js';
import { registerDiscoveryRoutes } from './routes/discovery.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerLyricsRoutes } from './routes/lyrics.js';
import { registerPlayerRoutes } from './routes/player.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerQueueRoutes } from './routes/queue.js';
import { registerRemoteRoutes } from './routes/remote.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerSourcesRoutes } from './routes/sources.js';
import { BridgeSocketHub } from './socketHub.js';

const log = createLogger('bridge:server');

export interface BridgeServerDeps {
  config: KaijinConfig;
  controller: PlayerController;
  audioSourceService: AudioSourceService;
  historyRepo: HistoryRepository;
  favoritesRepo: FavoritesRepository;
  playlistsRepo: PlaylistsRepository;
  eqRepo: EqRepository;
  cacheRepo?: CacheRepository;
  sessionRepo?: SessionRepository;
  profileRepo?: ProfileRepository;
  searchHistoryRepo?: SearchHistoryRepository;
  getActiveProfileId?: () => string;
  setActiveProfile?: (profileId: string) => {
    profile: ReturnType<ProfileRepository['getById']>;
    activeProfileId: string;
  };
  localMusicService: LocalMusicService;
  lyricsService: LyricsService;
  mediaCacheService?: MediaCacheService;
  discoveryService?: DiscoveryService;
  artistProfileService?: ArtistProfileService;
  diagnosticsService?: DiagnosticsService;
  lanRemoteService?: LanRemoteService;
}

export class KaijinBridgeServer {
  public readonly app: FastifyInstance;
  public readonly socketHub: BridgeSocketHub;
  private boundPort: number;

  constructor(private readonly deps: BridgeServerDeps) {
    this.boundPort = deps.config.bridgePort;

    this.app = Fastify({
      logger: false,
      bodyLimit: 2 * 1024 * 1024,
    });

    // Gracefully accept empty JSON bodies and text/plain sendBeacon payloads
    this.app.removeContentTypeParser('application/json');
    this.app.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (_req, body, done) => {
        const str = typeof body === 'string' ? body.trim() : '';
        if (!str) {
          done(null, {});
          return;
        }
        try {
          done(null, JSON.parse(str));
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );
    this.app.addContentTypeParser(
      'text/plain',
      { parseAs: 'string' },
      (_req, body, done) => {
        const str = typeof body === 'string' ? body.trim() : '';
        if (!str) {
          done(null, {});
          return;
        }
        try {
          done(null, JSON.parse(str));
        } catch {
          done(null, str);
        }
      },
    );

    void this.app.register(cors, {
      origin(origin, cb) {
        cb(null, isAllowedLocalOrigin(origin));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Kaijin-Token', 'Range'],
      exposedHeaders: [
        'Content-Range',
        'Content-Length',
        'Accept-Ranges',
        'Content-Type',
        'X-Audio-Codec',
        'X-Audio-Bitrate',
        'X-Audio-Sample-Rate',
        'X-Audio-Itag',
        'X-Audio-Loudness-Db',
        'X-Cache',
      ],
    });

    this.app.addHook('preHandler', createAuthPreHandler(deps.config.bridgeToken));

    registerHealthRoutes(this.app, {
      config: deps.config,
      controller: deps.controller,
    });
    registerPlayerRoutes(this.app, {
      controller: deps.controller,
      eqRepo: deps.eqRepo,
      sessionRepo: deps.sessionRepo,
    });
    registerQueueRoutes(this.app, { controller: deps.controller });
    registerSearchRoutes(this.app, {
      controller: deps.controller,
      localMusicService: deps.localMusicService,
      searchHistoryRepo: deps.searchHistoryRepo,
    });
    if (deps.profileRepo && deps.getActiveProfileId && deps.setActiveProfile) {
      registerProfileRoutes(this.app, {
        profileRepo: deps.profileRepo,
        getActiveProfileId: deps.getActiveProfileId,
        setActiveProfile: deps.setActiveProfile,
      });
    }
    registerLibraryRoutes(this.app, {
      controller: deps.controller,
      historyRepo: deps.historyRepo,
      favoritesRepo: deps.favoritesRepo,
      playlistsRepo: deps.playlistsRepo,
      discoveryService: deps.discoveryService,
    });
    registerLyricsRoutes(this.app, {
      controller: deps.controller,
      lyricsService: deps.lyricsService,
    });
    registerAudioStreamRoutes(this.app, {
      localMusicService: deps.localMusicService,
      audioSourceService: deps.audioSourceService,
      mediaCacheService: deps.mediaCacheService,
    });
    registerSourcesRoutes(this.app, {
      audioSourceService: deps.audioSourceService,
      controller: deps.controller,
    });
    if (deps.mediaCacheService) {
      registerCacheRoutes(this.app, {
        mediaCacheService: deps.mediaCacheService,
        localMusicService: deps.localMusicService,
        cacheRepo: deps.cacheRepo,
      });
    }
    if (deps.discoveryService) {
      registerDiscoveryRoutes(this.app, {
        controller: deps.controller,
        discoveryService: deps.discoveryService,
        artistProfileService: deps.artistProfileService,
      });
    }
    if (deps.diagnosticsService) {
      registerDiagnosticsRoutes(this.app, {
        diagnosticsService: deps.diagnosticsService,
      });
    }
    if (deps.lanRemoteService) {
      registerRemoteRoutes(this.app, {
        lanRemoteService: deps.lanRemoteService,
      });
    }

    this.app.setNotFoundHandler((req, reply) => {
      return reply.status(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Route ${req.method} ${req.url} not found`,
        },
      });
    });

    this.app.setErrorHandler((err: FastifyError | Error, _req, reply) => {
      if (isAppError(err)) {
        return reply.status(err.statusCode).send({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        });
      }

      if (err instanceof ZodError) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request validation failed',
            details: err.issues,
          },
        });
      }

      const fastifyErr = err as FastifyError;
      const statusCode =
        typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
          ? fastifyErr.statusCode
          : 500;

      if (statusCode >= 500) {
        log.error('Unhandled bridge error:', err);
      }

      return reply.status(statusCode).send({
        error: {
          code: fastifyErr.code || 'INTERNAL_ERROR',
          message: err.message || 'Internal server error',
        },
      });
    });

    this.socketHub = new BridgeSocketHub(
      this.app.server,
      deps.config.bridgeToken,
      deps.controller,
    );

    if (deps.lanRemoteService) {
      deps.lanRemoteService.onStatusChange((status) => {
        this.socketHub.emitRemoteStatus(status);
      });
    }
  }

  getPort(): number {
    return this.boundPort;
  }

  async start(): Promise<{ host: string; port: number }> {
    try {
      await this.app.listen({
        host: this.deps.config.bridgeHost,
        port: this.deps.config.bridgePort,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'EADDRINUSE' && this.deps.config.bridgePort !== 0) {
        log.warn(
          `Port ${this.deps.config.bridgePort} is already in use; falling back to an ephemeral loopback port`,
        );
        await this.app.listen({
          host: this.deps.config.bridgeHost,
          port: 0,
        });
      } else {
        throw err;
      }
    }
    const addr = this.app.server.address() as AddressInfo | null;
    if (addr && typeof addr.port === 'number') {
      this.boundPort = addr.port;
      this.deps.config.bridgePort = addr.port;
    }
    log.info(
      `Local Bridge REST + Socket.io listening on http://${this.deps.config.bridgeHost}:${this.boundPort}`,
    );
    return {
      host: this.deps.config.bridgeHost,
      port: this.boundPort,
    };
  }

  async close(): Promise<void> {
    await this.socketHub.close();
    await this.app.close();
    log.info('Fastify bridge server closed');
  }
}

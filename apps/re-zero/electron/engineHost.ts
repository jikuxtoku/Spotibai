import fs from 'node:fs';
import path from 'node:path';
import { app, net } from 'electron';
import type {
  AudioEngineStatus,
  SearchFilterSource,
  SearchResult,
  SearchSource,
  Track,
  YtDlpCheckUpdateResponse,
  YtDlpUpdateResponse,
} from '@kaijin-re-zero/shared';
import { createKaijinRuntime, type KaijinRuntime } from '../../kaijin/src/index';
import { onLogEntry, type LogEntry } from '../../kaijin/src/utils/logger';
import type { AppPaths } from './paths';

export type EngineStartupStage =
  | 'initializing-engine'
  | 'loading-library'
  | 'restoring-session'
  | 'ready'
  | 'offline'
  | 'failed';

export type EngineStartupErrorCode =
  | 'DB_ERROR'
  | 'PORT_BIND_ERROR'
  | 'OFFLINE'
  | 'YTDLP_MISSING'
  | 'ENGINE_INIT_ERROR'
  | null;

export interface EngineStartupChecks {
  dbReady: boolean;
  innertubeReady: boolean;
  ytDlpReady: boolean;
  proxyReady: boolean;
}

export interface EngineStartupStatus {
  stage: EngineStartupStage;
  message: string;
  progress: number;
  reason?: string | null;
  code?: EngineStartupErrorCode;
  bridgeUrl?: string;
  proxyPort?: number | null;
  startupMs?: number;
  checks?: EngineStartupChecks;
  audioEngine?: AudioEngineStatus | null;
}

// Legacy-friendly type aliases so consumers using the old names stay cleanly typed
export type BackendStartupStage = EngineStartupStage;
export type BackendErrorCode = EngineStartupErrorCode;
export type BackendStartupStatus = EngineStartupStatus;

export interface AudioSourceRuntimeUrl {
  bridgeUrl: string;
  bridgeToken: string;
  host: string;
  port: number | null;
}

export interface AudioSourceUrlResolution {
  source: SearchSource;
  loadType: 'track' | 'playlist' | 'empty';
  playlistName: string | null;
  tracks: Track[];
}

export interface EngineHostOptions {
  appPaths: AppPaths;
  musicDir: string;
  onStatusChange?: (status: EngineStartupStatus) => void;
  onRuntimeUrlChanged?: (info: AudioSourceRuntimeUrl) => void;
}

const MAX_RECENT_LOGS = 120;
const INNERTUBE_INIT_TIMEOUT_MS = 3500;
const VALID_SEARCH_SOURCES: ReadonlySet<SearchFilterSource> = new Set([
  'all',
  'youtube',
  'ytmusic',
  'spotify',
  'soundcloud',
  'bandcamp',
  'local',
  'url',
]);

function makeDefaultAudioEngineStatus(proxyPort: number | null = null): AudioEngineStatus {
  return {
    state: 'initializing',
    primaryEngine: 'youtubei',
    innertubeReady: false,
    ytDlpReady: false,
    ytDlpVersion: null,
    ytDlpSource: 'missing',
    ytDlpPath: null,
    soundcloudReady: false,
    spotifyMode: 'public',
    proxyPort,
    activeYtDlpProcesses: 0,
  };
}

function parsePreferredPort(bridgeUrl: string): number {
  try {
    const parsed = new URL(bridgeUrl);
    const isLoopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1';
    if (!isLoopback) return 4789;
    const rawPort = parsed.port ? Number.parseInt(parsed.port, 10) : 4789;
    if (Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535) {
      return rawPort;
    }
  } catch {
    // Fall back to default port
  }
  return 4789;
}

function resolveResourcesDir(): string {
  const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const electronResources =
    typeof process.resourcesPath === 'string' && process.resourcesPath.trim().length > 0
      ? process.resourcesPath
      : '';

  if (app.isPackaged && electronResources) {
    return electronResources;
  }

  const candidates = Array.from(
    new Set(
      [
        process.env.SPOTIBAI_RESOURCES_DIR?.trim() || '',
        process.env.SPOTIBAI_PROJECT_ROOT?.trim() || '',
        electronResources,
        path.resolve(__dirname, '..', '..', '..'),
        path.resolve(process.cwd(), '..', '..'),
        process.cwd(),
      ].filter(Boolean),
    ),
  );

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'bin', exeName)) ||
      fs.existsSync(path.join(dir, 'infra', 'bin', exeName))
    ) {
      return dir;
    }
  }

  return electronResources || path.resolve(__dirname, '..', '..', '..');
}

function isNetworkOnline(): boolean {
  if (process.env.SPOTIBAI_SIMULATE_OFFLINE === '1') {
    return false;
  }
  try {
    return net.isOnline();
  } catch {
    return true;
  }
}

export class EngineHost {
  private readonly appPaths: AppPaths;
  private readonly musicDir: string;
  private readonly onStatusChange?: (status: EngineStartupStatus) => void;
  private readonly onRuntimeUrlChanged?: (info: AudioSourceRuntimeUrl) => void;

  private runtime: KaijinRuntime | null = null;
  private unsubscribeKaijinLogs: (() => void) | null = null;
  private audioStatusListener: ((status: AudioEngineStatus) => void) | null = null;
  private logStream: fs.WriteStream | null = null;
  private recentLogs: string[] = [];
  private sensitiveTokens: string[] = [];

  private runGeneration = 0;
  private startPromise: Promise<EngineStartupStatus> | null = null;
  private stopped = false;
  private backgroundThrottled = false;

  private runtimeHost = '127.0.0.1';
  private runtimePort: number | null = null;
  private runtimeUrl = 'http://127.0.0.1:4789';
  private runtimeToken = '';

  private status: EngineStartupStatus = {
    stage: 'initializing-engine',
    message: 'Initializing audio engine…',
    progress: 0.15,
    reason: null,
    code: null,
    checks: {
      dbReady: false,
      innertubeReady: false,
      ytDlpReady: false,
      proxyReady: false,
    },
    audioEngine: null,
  };

  constructor(options: EngineHostOptions) {
    this.appPaths = options.appPaths;
    this.musicDir = options.musicDir;
    this.onStatusChange = options.onStatusChange;
    this.onRuntimeUrlChanged = options.onRuntimeUrlChanged;
  }

  getRuntime(): KaijinRuntime | null {
    return this.runtime;
  }

  getStatus(): EngineStartupStatus {
    return {
      ...this.status,
      checks: this.status.checks ? { ...this.status.checks } : undefined,
      audioEngine: this.status.audioEngine ? { ...this.status.audioEngine } : null,
    };
  }

  getRuntimeUrl(): AudioSourceRuntimeUrl {
    return {
      bridgeUrl: this.runtimeUrl,
      bridgeToken: this.runtimeToken,
      host: this.runtimeHost,
      port: this.runtimePort,
    };
  }

  getAudioSourceStatus(): AudioEngineStatus {
    if (this.runtime) {
      return this.runtime.audioSourceService.getStatus();
    }
    return this.status.audioEngine
      ? { ...this.status.audioEngine }
      : makeDefaultAudioEngineStatus(this.runtimePort);
  }

  getRecentLogs(limit = 100): string[] {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    if (this.recentLogs.length > 0) {
      return this.recentLogs.slice(-safeLimit);
    }
    try {
      if (!fs.existsSync(this.appPaths.logPath)) return [];
      const raw = fs.readFileSync(this.appPaths.logPath, 'utf8');
      return raw
        .split(/\r?\n/)
        .map((line) => this.redactSensitive(line.trimEnd()))
        .filter((line) => line.length > 0)
        .slice(-safeLimit);
    } catch {
      return [];
    }
  }

  private registerSensitiveToken(token: string | undefined | null): void {
    const trimmed = (token ?? '').trim();
    if (trimmed.length >= 8 && !this.sensitiveTokens.includes(trimmed)) {
      this.sensitiveTokens.push(trimmed);
    }
  }

  private redactSensitive(line: string): string {
    let out = line;
    for (const secret of this.sensitiveTokens) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    out = out
      .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, '$1[REDACTED]')
      .replace(/(x-kaijin-token\s*:\s*)\S+/gi, '$1[REDACTED]')
      .replace(/(client_secret\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1[REDACTED]')
      .replace(/(bridge_token\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1[REDACTED]');
    return out;
  }

  private setStatus(next: EngineStartupStatus): void {
    this.status = {
      ...next,
      checks: next.checks ? { ...next.checks } : undefined,
      audioEngine: next.audioEngine ? { ...next.audioEngine } : null,
    };
    this.onStatusChange?.(this.getStatus());
  }

  private writeLog(line: string): void {
    const ts = new Date().toISOString();
    const formatted = `[${ts}] ${this.redactSensitive(line)}`;
    this.recentLogs.push(formatted);
    if (this.recentLogs.length > MAX_RECENT_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS);
    }
    if (this.logStream && !this.logStream.destroyed) {
      this.logStream.write(`${formatted}\n`);
    }
  }

  private openLogStream(): void {
    try {
      fs.mkdirSync(path.dirname(this.appPaths.logPath), { recursive: true });
      if (this.logStream && !this.logStream.destroyed) {
        this.logStream.end();
      }
      this.logStream = fs.createWriteStream(this.appPaths.logPath, { flags: 'w' });
    } catch {
      this.logStream = null;
    }
  }

  private attachKaijinLogSubscription(): void {
    if (this.unsubscribeKaijinLogs) {
      this.unsubscribeKaijinLogs();
      this.unsubscribeKaijinLogs = null;
    }
    this.unsubscribeKaijinLogs = onLogEntry((entry: LogEntry) => {
      if (entry.level === 'debug') return;
      this.writeLog(`[${entry.level.toUpperCase()}] (${entry.scope}) ${entry.message}`);
    });
  }

  private detachAudioStatusListener(): void {
    if (this.runtime && this.audioStatusListener) {
      this.runtime.audioSourceService.off('statusChange', this.audioStatusListener);
    }
    this.audioStatusListener = null;
  }

  private isAborted(gen: number): boolean {
    return this.stopped || this.runGeneration !== gen;
  }

  async ensureStarted(bridgeUrl: string, bridgeToken = ''): Promise<EngineStartupStatus> {
    if (this.stopped) {
      return this.getStatus();
    }
    if (this.runtime && (this.status.stage === 'ready' || this.status.stage === 'offline')) {
      return this.getStatus();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const gen = ++this.runGeneration;
    this.startPromise = this.runStartupSequence(gen, bridgeUrl, bridgeToken).finally(() => {
      if (this.runGeneration === gen) {
        this.startPromise = null;
      }
    });
    return this.startPromise;
  }

  private async runStartupSequence(
    gen: number,
    bridgeUrl: string,
    bridgeToken: string,
  ): Promise<EngineStartupStatus> {
    const startedAt = Date.now();
    const cleanConfiguredUrl = bridgeUrl.replace(/\/+$/, '') || 'http://127.0.0.1:4789';
    const preferredPort = parsePreferredPort(cleanConfiguredUrl);

    this.runtimeUrl = cleanConfiguredUrl;
    this.runtimeToken = bridgeToken.trim();
    this.runtimePort = null;

    this.registerSensitiveToken(this.runtimeToken);
    this.registerSensitiveToken(process.env.SPOTIFY_CLIENT_SECRET);
    this.registerSensitiveToken(process.env.BRIDGE_TOKEN);

    this.openLogStream();
    this.attachKaijinLogSubscription();

    const checks: EngineStartupChecks = {
      dbReady: false,
      innertubeReady: false,
      ytDlpReady: false,
      proxyReady: false,
    };

    // Optional external standalone backend escape hatch for dev debugging only
    if (process.env.SPOTIBAI_EXTERNAL_BACKEND === '1') {
      return this.connectExternalBackend(gen, cleanConfiguredUrl, this.runtimeToken, startedAt);
    }

    // Stage 1: Initialize SQLite DB, migrations, directories, and in-process runtime
    this.setStatus({
      stage: 'initializing-engine',
      message: 'Initializing audio engine…',
      progress: 0.22,
      reason: null,
      code: null,
      bridgeUrl: this.runtimeUrl,
      proxyPort: null,
      checks,
      audioEngine: makeDefaultAudioEngineStatus(null),
    });

    this.writeLog(
      `Booting in-process audio engine (${this.appPaths.isPortable ? 'portable' : 'installer'} mode, dataDir=${this.appPaths.dataDir})`,
    );

    try {
      fs.mkdirSync(this.appPaths.dataDir, { recursive: true });
      fs.mkdirSync(this.appPaths.binDir, { recursive: true });
      fs.mkdirSync(this.appPaths.innertubeCacheDir, { recursive: true });
      fs.mkdirSync(this.appPaths.mediaCacheDir, { recursive: true });
    } catch (err) {
      this.writeLog(
        `Warning: could not pre-create data subdirectories: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const resourcesDir = resolveResourcesDir();
    this.writeLog(`Resolved resourcesDir=${resourcesDir}`);

    let runtime: KaijinRuntime;
    try {
      runtime = createKaijinRuntime({
        dbPath: this.appPaths.dbPath,
        cacheDir: this.appPaths.mediaCacheDir,
        userDataDir: this.appPaths.dataDir,
        resourcesDir,
        bridgeHost: '127.0.0.1',
        bridgePort: preferredPort,
        bridgeToken: this.runtimeToken,
        musicDir: this.musicDir,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.writeLog(`SQLite / runtime initialization failed: ${reason}`);
      const isDbError = /sqlite|database|schema|migration/i.test(reason);
      const failedStatus: EngineStartupStatus = {
        stage: 'failed',
        message: isDbError ? 'Database initialization failed' : 'Audio engine failed to initialize',
        progress: 0.25,
        reason,
        code: isDbError ? 'DB_ERROR' : 'ENGINE_INIT_ERROR',
        bridgeUrl: this.runtimeUrl,
        proxyPort: null,
        startupMs: Date.now() - startedAt,
        checks,
        audioEngine: null,
      };
      this.setStatus(failedStatus);
      return failedStatus;
    }

    if (this.isAborted(gen)) {
      await runtime.stop().catch(() => undefined);
      return this.getStatus();
    }

    this.runtime = runtime;
    this.runtime.mediaCacheService.setBackgroundThrottle(this.backgroundThrottled);
    this.runtimeToken = runtime.config.bridgeToken;
    this.registerSensitiveToken(this.runtimeToken);

    // Check 1: Verify SQLite DB is open & migrations applied
    try {
      const migrationRow = runtime.dbClient.sqlite
        .prepare<[], { version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations')
        .get();
      checks.dbReady = runtime.dbClient.sqlite.open;
      this.writeLog(
        `Check 1 PASS: SQLite open (${this.appPaths.dbPath}, migration v${migrationRow?.version ?? 0})`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.writeLog(`Check 1 FAIL: SQLite verification failed: ${reason}`);
      await runtime.stop().catch(() => undefined);
      if (this.runtime === runtime) this.runtime = null;
      const failedStatus: EngineStartupStatus = {
        stage: 'failed',
        message: 'Database verification failed',
        progress: 0.3,
        reason,
        code: 'DB_ERROR',
        bridgeUrl: this.runtimeUrl,
        proxyPort: null,
        startupMs: Date.now() - startedAt,
        checks,
        audioEngine: null,
      };
      this.setStatus(failedStatus);
      return failedStatus;
    }

    // Check 3 (fast sync check): Verify yt-dlp.exe binary presence (<1ms)
    const ytDlpBin = runtime.audioSourceService.ytDlpManager.resolveBinary();
    checks.ytDlpReady = ytDlpBin.path !== null;
    if (checks.ytDlpReady) {
      this.writeLog(`Check 3 PASS: yt-dlp.exe resolved (${ytDlpBin.source}: ${ytDlpBin.path})`);
    } else {
      this.writeLog(
        'Check 3 WARN: yt-dlp.exe binary not found (primary youtubei.js still active, fallback unavailable)',
      );
    }

    // Stage 2: Parallel local library scan + youtubei.js Innertube init (bounded ~3.5s) + Fastify loopback proxy bind
    this.setStatus({
      stage: 'loading-library',
      message: 'Loading library…',
      progress: 0.52,
      reason: null,
      code: null,
      bridgeUrl: this.runtimeUrl,
      proxyPort: null,
      checks,
      audioEngine: runtime.audioSourceService.getStatus(),
    });

    const simulateOffline = process.env.SPOTIBAI_SIMULATE_OFFLINE === '1';
    let boundAddress: { host: string; port: number };
    try {
      const [localFiles, , address] = await Promise.all([
        runtime.localMusicService.rescan(),
        simulateOffline
          ? Promise.resolve(runtime.audioSourceService.getStatus())
          : runtime.audioSourceService.init(INNERTUBE_INIT_TIMEOUT_MS),
        runtime.bridgeServer.start(),
      ]);
      boundAddress = address;
      runtime.audioSourceService.setProxyPort(address.port);

      if (this.isAborted(gen)) {
        await runtime.stop().catch(() => undefined);
        if (this.runtime === runtime) this.runtime = null;
        return this.getStatus();
      }

      checks.proxyReady = address.port > 0;
      this.runtimeHost = address.host || '127.0.0.1';
      this.runtimePort = address.port;
      this.runtimeUrl = `http://${this.runtimeHost}:${address.port}`;
      this.writeLog(
        `Check 4 PASS: Local Fastify audio proxy bound at ${this.runtimeUrl} (${localFiles.length} local file(s) scanned)`,
      );

      this.onRuntimeUrlChanged?.(this.getRuntimeUrl());
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.writeLog(`Engine startup failed while binding proxy / loading library: ${reason}`);
      await runtime.stop().catch(() => undefined);
      if (this.runtime === runtime) this.runtime = null;
      const isPortErr = /EADDRINUSE|EACCES|port|listen/i.test(reason);
      const failedStatus: EngineStartupStatus = {
        stage: 'failed',
        message: isPortErr ? 'Could not start local audio proxy' : 'Failed to start audio engine',
        progress: 0.55,
        reason,
        code: isPortErr ? 'PORT_BIND_ERROR' : 'ENGINE_INIT_ERROR',
        bridgeUrl: this.runtimeUrl,
        proxyPort: null,
        startupMs: Date.now() - startedAt,
        checks,
        audioEngine: null,
      };
      this.setStatus(failedStatus);
      return failedStatus;
    }

    // Subscribe to subsequent live AudioSourceService status updates (e.g. yt-dlp version warm, self-update, SoundCloud ready)
    this.detachAudioStatusListener();
    this.audioStatusListener = (liveEngineStatus: AudioEngineStatus) => {
      if (this.isAborted(gen)) return;
      if (this.status.stage === 'ready' || this.status.stage === 'offline') {
        this.setStatus({
          ...this.status,
          checks: {
            dbReady: this.status.checks?.dbReady ?? true,
            innertubeReady: liveEngineStatus.innertubeReady,
            ytDlpReady: liveEngineStatus.ytDlpReady,
            proxyReady: this.status.checks?.proxyReady ?? true,
          },
          audioEngine: liveEngineStatus,
        });
      }
    };
    runtime.audioSourceService.on('statusChange', this.audioStatusListener);

    // Check 2: Evaluate youtubei.js Innertube & online/offline status
    const engineStatus = runtime.audioSourceService.getStatus();
    checks.innertubeReady = engineStatus.innertubeReady;
    checks.ytDlpReady = engineStatus.ytDlpReady;

    const online = isNetworkOnline();
    this.writeLog(
      `Check 2: innertubeReady=${engineStatus.innertubeReady}, ytDlpReady=${engineStatus.ytDlpReady} (${engineStatus.ytDlpSource}), soundcloudReady=${engineStatus.soundcloudReady}, spotifyMode=${engineStatus.spotifyMode}, netOnline=${online}`,
    );

    const isOffline =
      simulateOffline ||
      !online ||
      (!engineStatus.innertubeReady && !engineStatus.ytDlpReady);

    if (isOffline) {
      const offlineReason = !online || simulateOffline
        ? 'No internet connection detected. You can open Spotibai offline to play local and cached tracks.'
        : 'Could not reach YouTube Music and no local yt-dlp.exe fallback binary was found.';
      this.writeLog(`Startup completed in OFFLINE mode (${Date.now() - startedAt}ms): ${offlineReason}`);
      const offlineStatus: EngineStartupStatus = {
        stage: 'offline',
        message: 'You appear to be offline',
        progress: 1,
        reason: offlineReason,
        code: !online || simulateOffline ? 'OFFLINE' : 'YTDLP_MISSING',
        bridgeUrl: this.runtimeUrl,
        proxyPort: boundAddress.port,
        startupMs: Date.now() - startedAt,
        checks,
        audioEngine: {
          ...engineStatus,
          state: 'offline',
        },
      };
      this.setStatus(offlineStatus);
      return offlineStatus;
    }

    // Stage 3: Restoring session / verifying local playback state readiness
    this.setStatus({
      stage: 'restoring-session',
      message: 'Restoring session…',
      progress: 0.85,
      reason: null,
      code: null,
      bridgeUrl: this.runtimeUrl,
      proxyPort: boundAddress.port,
      checks,
      audioEngine: engineStatus,
    });

    const elapsedMs = Date.now() - startedAt;
    const readyMessage =
      engineStatus.state === 'fallback'
        ? 'Ready (fallback engine active)'
        : 'Ready';

    this.writeLog(
      `Audio engine READY in ${elapsedMs}ms | Proxy: ${this.runtimeUrl} | State: ${engineStatus.state}`,
    );

    const readyStatus: EngineStartupStatus = {
      stage: 'ready',
      message: readyMessage,
      progress: 1,
      reason: null,
      code: null,
      bridgeUrl: this.runtimeUrl,
      proxyPort: boundAddress.port,
      startupMs: elapsedMs,
      checks,
      audioEngine: engineStatus,
    };
    this.setStatus(readyStatus);
    return readyStatus;
  }

  private async connectExternalBackend(
    gen: number,
    cleanBridgeUrl: string,
    bridgeToken: string,
    startedAt: number,
  ): Promise<EngineStartupStatus> {
    this.writeLog(`SPOTIBAI_EXTERNAL_BACKEND=1: probing external bridge at ${cleanBridgeUrl}/api/health`);
    this.setStatus({
      stage: 'loading-library',
      message: 'Connecting to external audio bridge…',
      progress: 0.5,
      bridgeUrl: cleanBridgeUrl,
      proxyPort: parsePreferredPort(cleanBridgeUrl),
    });

    for (let attempt = 1; attempt <= 20 && !this.isAborted(gen); attempt += 1) {
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (bridgeToken) headers['X-Kaijin-Token'] = bridgeToken;
        const res = await fetch(`${cleanBridgeUrl}/api/health`, {
          headers,
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; audioEngine?: AudioEngineStatus };
          if (data?.ok) {
            const port = parsePreferredPort(cleanBridgeUrl);
            this.runtimePort = port;
            this.runtimeUrl = cleanBridgeUrl;
            const ready: EngineStartupStatus = {
              stage: 'ready',
              message: 'Ready',
              progress: 1,
              bridgeUrl: cleanBridgeUrl,
              proxyPort: port,
              startupMs: Date.now() - startedAt,
              checks: {
                dbReady: true,
                innertubeReady: Boolean(data.audioEngine?.innertubeReady),
                ytDlpReady: Boolean(data.audioEngine?.ytDlpReady),
                proxyReady: true,
              },
              audioEngine: data.audioEngine ?? null,
            };
            this.setStatus(ready);
            return ready;
          }
        }
      } catch {
        // Retry until ready
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const failed: EngineStartupStatus = {
      stage: 'failed',
      message: 'External audio bridge unreachable',
      progress: 0.5,
      reason: `Could not reach ${cleanBridgeUrl}/api/health`,
      code: 'ENGINE_INIT_ERROR',
      bridgeUrl: cleanBridgeUrl,
      startupMs: Date.now() - startedAt,
    };
    this.setStatus(failed);
    return failed;
  }

  async restart(bridgeUrl: string, bridgeToken = ''): Promise<EngineStartupStatus> {
    this.runGeneration += 1;
    await this.stopRuntimeOnly();
    this.stopped = false;
    this.startPromise = null;
    return this.ensureStarted(bridgeUrl, bridgeToken);
  }

  async search(
    query: string,
    source: SearchFilterSource = 'all',
    limit = 15,
  ): Promise<SearchResult> {
    const safeSource: SearchFilterSource = VALID_SEARCH_SOURCES.has(source) ? source : 'all';
    const clampedLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 15)));
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (!trimmed) {
      return { source: safeSource, loadType: 'empty', tracks: [] };
    }

    const runtime = await this.waitForRuntime();
    if (!runtime) {
      return {
        source: safeSource,
        loadType: 'error',
        tracks: [],
        providerErrors: { engine: 'Audio engine is not running.' },
      };
    }

    return runtime.audioSourceService.search(trimmed, safeSource, clampedLimit);
  }

  async resolveUrl(url: string): Promise<AudioSourceUrlResolution> {
    const trimmed = typeof url === 'string' ? url.trim() : '';
    if (!trimmed) {
      return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    }

    const runtime = await this.waitForRuntime();
    if (!runtime) {
      return { source: 'url', loadType: 'empty', playlistName: null, tracks: [] };
    }

    return runtime.audioSourceService.resolveUrl(trimmed);
  }

  async checkYtDlpUpdate(): Promise<YtDlpCheckUpdateResponse> {
    const runtime = await this.waitForRuntime();
    if (!runtime) {
      return {
        currentVersion: null,
        latestVersion: null,
        updateAvailable: false,
        source: 'missing',
        releaseUrl: null,
      };
    }
    return runtime.audioSourceService.checkYtDlpUpdate();
  }

  async updateYtDlp(): Promise<YtDlpUpdateResponse> {
    const runtime = await this.waitForRuntime();
    if (!runtime) {
      return {
        updated: false,
        previousVersion: null,
        version: null,
        path: null,
        source: 'missing',
        message: 'Audio engine is not running.',
      };
    }
    return runtime.audioSourceService.updateYtDlp();
  }

  setBackgroundThrottle(throttled: boolean): void {
    this.backgroundThrottled = Boolean(throttled);
    this.runtime?.mediaCacheService.setBackgroundThrottle(this.backgroundThrottled);
  }

  private async waitForRuntime(): Promise<KaijinRuntime | null> {
    if (this.runtime) return this.runtime;
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    return this.runtime;
  }

  private async stopRuntimeOnly(): Promise<void> {
    this.detachAudioStatusListener();
    const active = this.runtime;
    this.runtime = null;
    if (active) {
      try {
        await active.stop();
      } catch (err) {
        this.writeLog(
          `Error stopping in-process runtime: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Synchronous belt-and-suspenders guard called from `will-quit` in case Electron exits
   * abruptly before async `stop()` completes — kills all active `yt-dlp.exe` child trees immediately.
   */
  forceKillSync(): void {
    try {
      this.runtime?.audioSourceService.shutdown();
    } catch {
      // Ignore shutdown errors during final exit
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.runGeneration += 1;
    this.writeLog('Stopping in-process audio engine…');
    await this.stopRuntimeOnly();

    if (this.unsubscribeKaijinLogs) {
      this.unsubscribeKaijinLogs();
      this.unsubscribeKaijinLogs = null;
    }

    if (this.logStream && !this.logStream.destroyed) {
      this.logStream.end();
      this.logStream = null;
    }
  }
}

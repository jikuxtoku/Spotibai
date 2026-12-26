import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  ServerSocketEventSchemas,
  type BridgeSettings,
  type ClientToServerEvents,
  type LibraryUpdatePayload,
  type LogEntry,
  type PlayerState,
  type QueueState,
  type RemoteCommandPayload,
  type RemoteStatus,
  type StateSnapshotPayload,
  type ToastPayload,
} from '@kaijin-re-zero/shared';
import type { z } from 'zod';
import { isTauriRuntime } from './tauriBridge';

export interface SocketHandlers {
  onConnect: () => void;
  onDisconnect: (reason: string) => void;
  onConnectError: (error: Error) => void;
  onStateSnapshot: (payload: StateSnapshotPayload) => void;
  onPlayerUpdate: (payload: PlayerState) => void;
  onQueueUpdate: (payload: QueueState) => void;
  onLibraryUpdate: (payload: LibraryUpdatePayload) => void;
  onSettingsUpdate: (payload: BridgeSettings) => void;
  onToastNotify: (payload: ToastPayload) => void;
  onDiagnosticsLog?: (entry: LogEntry) => void;
  onRemoteStatus?: (status: RemoteStatus) => void;
  onRemoteCommand?: (command: RemoteCommandPayload) => void;
  onBackgroundReconcile?: (payload: { player: PlayerState; queue: QueueState }) => void;
}

function parseSocketPayload<T>(schema: z.ZodType<T>, payload: unknown, eventName: string): T {
  const result = schema.safeParse(payload);
  if (result.success) {
    return result.data;
  }
  console.warn(`[Spotibai Event] Schema validation warning on "${eventName}":`, result.error.issues);
  return payload as T;
}

/**
 * Tauri v2 event bus replacing `socket.io-client`.
 * Routes all 9 realtime server events + `audio:background-reconcile` through typed Tauri events
 * and emits client actions directly via Tauri `invoke` commands.
 */
class KaijinSocketManager {
  private connected = false;
  private handlers: SocketHandlers | null = null;
  private unlisteners: UnlistenFn[] = [];
  private diagnosticsListeners = new Set<(entry: LogEntry) => void>();
  private remoteStatusListeners = new Set<(status: RemoteStatus) => void>();
  private volumeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingVolume: number | null = null;
  private connectEpoch = 0;

  connect(_bridgeUrl: string, _token: string, handlers: SocketHandlers): void {
    this.disconnect();
    this.handlers = handlers;
    const epoch = ++this.connectEpoch;

    if (!isTauriRuntime()) {
      return;
    }

    const addListener = <T>(name: string, cb: (payload: T) => void) => {
      void listen<T>(name, (ev) => {
        if (this.connectEpoch !== epoch) return;
        cb(ev.payload);
      }).then((fn) => {
        if (this.connectEpoch !== epoch) {
          fn();
        } else {
          this.unlisteners.push(fn);
        }
      });
    };

    addListener<unknown>('state:snapshot', (raw) => {
      this.handlers?.onStateSnapshot(
        parseSocketPayload(ServerSocketEventSchemas['state:snapshot'], raw, 'state:snapshot'),
      );
    });
    addListener<unknown>('player:update', (raw) => {
      this.handlers?.onPlayerUpdate(
        parseSocketPayload(ServerSocketEventSchemas['player:update'], raw, 'player:update'),
      );
    });
    addListener<unknown>('queue:update', (raw) => {
      this.handlers?.onQueueUpdate(
        parseSocketPayload(ServerSocketEventSchemas['queue:update'], raw, 'queue:update'),
      );
    });
    addListener<unknown>('library:update', (raw) => {
      this.handlers?.onLibraryUpdate(
        parseSocketPayload(ServerSocketEventSchemas['library:update'], raw, 'library:update'),
      );
    });
    addListener<unknown>('settings:update', (raw) => {
      this.handlers?.onSettingsUpdate(
        parseSocketPayload(ServerSocketEventSchemas['settings:update'], raw, 'settings:update'),
      );
    });
    addListener<unknown>('toast:notify', (raw) => {
      this.handlers?.onToastNotify(
        parseSocketPayload(ServerSocketEventSchemas['toast:notify'], raw, 'toast:notify'),
      );
    });
    addListener<unknown>('diagnostics:log', (raw) => {
      const entry = parseSocketPayload(
        ServerSocketEventSchemas['diagnostics:log'],
        raw,
        'diagnostics:log',
      );
      this.handlers?.onDiagnosticsLog?.(entry);
      for (const cb of this.diagnosticsListeners) {
        cb(entry);
      }
    });
    addListener<unknown>('remote:status', (raw) => {
      const status = parseSocketPayload(
        ServerSocketEventSchemas['remote:status'],
        raw,
        'remote:status',
      );
      this.handlers?.onRemoteStatus?.(status);
      for (const cb of this.remoteStatusListeners) {
        cb(status);
      }
    });
    addListener<unknown>('remote:command', (raw) => {
      this.handlers?.onRemoteCommand?.(
        parseSocketPayload(ServerSocketEventSchemas['remote:command'], raw, 'remote:command'),
      );
    });
    addListener<{ player: PlayerState; queue: QueueState }>(
      'audio:background-reconcile',
      (payload) => {
        if (payload?.player && payload?.queue) {
          this.handlers?.onBackgroundReconcile?.(payload);
        }
      },
    );

    void (async () => {
      try {
        const [snap, settings] = await Promise.all([
          invoke<{ player: PlayerState; queue: QueueState }>('player_get'),
          invoke<BridgeSettings>('settings_get'),
        ]);
        if (this.connectEpoch !== epoch) return;
        this.connected = true;
        this.handlers?.onConnect();
        this.handlers?.onStateSnapshot({
          player: snap.player,
          queue: snap.queue,
          settings,
        });
        if (this.diagnosticsListeners.size > 0) {
          void invoke('diagnostics_set_subscribed', { subscribed: true }).catch(() => undefined);
        }
      } catch (err) {
        if (this.connectEpoch !== epoch) return;
        this.connected = false;
        this.handlers?.onConnectError(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }

  disconnect(): void {
    this.connectEpoch += 1;
    if (this.volumeDebounceTimer) {
      clearTimeout(this.volumeDebounceTimer);
      this.volumeDebounceTimer = null;
    }
    this.pendingVolume = null;
    for (const fn of this.unlisteners) {
      fn();
    }
    this.unlisteners = [];
    if (this.connected) {
      this.connected = false;
      this.handlers?.onDisconnect('io client disconnect');
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  subscribeDiagnostics(cb: (entry: LogEntry) => void): () => void {
    const wasEmpty = this.diagnosticsListeners.size === 0;
    this.diagnosticsListeners.add(cb);
    if (wasEmpty && this.connected && isTauriRuntime()) {
      void invoke('diagnostics_set_subscribed', { subscribed: true }).catch(() => undefined);
    }
    return () => {
      this.diagnosticsListeners.delete(cb);
      if (this.diagnosticsListeners.size === 0 && this.connected && isTauriRuntime()) {
        void invoke('diagnostics_set_subscribed', { subscribed: false }).catch(() => undefined);
      }
    };
  }

  onRemoteStatus(cb: (status: RemoteStatus) => void): () => void {
    this.remoteStatusListeners.add(cb);
    return () => {
      this.remoteStatusListeners.delete(cb);
    };
  }

  emit<K extends keyof ClientToServerEvents>(
    event: K,
    ...args: Parameters<ClientToServerEvents[K]>
  ): boolean {
    if (!this.connected || !isTauriRuntime()) {
      return false;
    }
    const evName = String(event);
    const payload = args[0] as Record<string, unknown> | undefined;

    switch (evName) {
      case 'state:request':
        void Promise.all([
          invoke<{ player: PlayerState; queue: QueueState }>('player_get'),
          invoke<BridgeSettings>('settings_get'),
        ])
          .then(([snap, settings]) => {
            this.handlers?.onStateSnapshot({
              player: snap.player,
              queue: snap.queue,
              settings,
            });
          })
          .catch(() => undefined);
        return true;
      case 'player:volume': {
        const vol = Number(payload?.volume ?? 80);
        this.pendingVolume = vol;
        if (!this.volumeDebounceTimer) {
          this.volumeDebounceTimer = setTimeout(() => {
            this.volumeDebounceTimer = null;
            if (this.pendingVolume !== null) {
              const v = this.pendingVolume;
              this.pendingVolume = null;
              void invoke('player_volume', { payload: { volume: v } }).catch(() => undefined);
            }
          }, 80);
        }
        return true;
      }
      case 'player:seek':
        void invoke('player_seek', { payload }).catch(() => undefined);
        return true;
      case 'player:toggle':
        void invoke('player_toggle').catch(() => undefined);
        return true;
      case 'player:pause':
        void invoke('player_pause').catch(() => undefined);
        return true;
      case 'player:resume':
        void invoke('player_resume').catch(() => undefined);
        return true;
      case 'player:skip':
        void invoke('player_skip', { payload }).catch(() => undefined);
        return true;
      case 'player:previous':
        void invoke('player_previous').catch(() => undefined);
        return true;
      case 'diagnostics:subscribe':
        void invoke('diagnostics_set_subscribed', { subscribed: true }).catch(() => undefined);
        return true;
      case 'diagnostics:unsubscribe':
        void invoke('diagnostics_set_subscribed', { subscribed: false }).catch(() => undefined);
        return true;
      case 'player:sync':
        if (payload?.player && payload?.queue) {
          void invoke('player_sync', {
            player: payload.player,
            queue: payload.queue,
          }).catch(() => undefined);
        }
        return true;
      default:
        return true;
    }
  }
}

export const socketClient = new KaijinSocketManager();

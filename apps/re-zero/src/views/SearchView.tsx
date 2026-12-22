import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  FolderOpen,
  HardDrive,
  Link2,
  ListEnd,
  ListPlus,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import {
  isSameTrackId,
  sanitizeArtistName,
  sanitizeTrackTitle,
  type LocalAudioFile,
  type SearchFilterSource,
  type SearchResult,
  type SearchSource,
  type Track,
} from '@kaijin-re-zero/shared';
import { ArtworkImage } from '@/components/ArtworkImage';
import { getSourceBadgeClass, SourceBrandMark, SpotifyMark } from '@/components/BrandIcons';
import { LiquidMorphPill } from '@/components/LiquidMorph';
import { TrackRow } from '@/components/TrackRow';
import { VirtualTrackList } from '@/components/VirtualTrackList';
import { apiClient } from '@/lib/apiClient';
import { formatFileSize, formatTime } from '@/lib/format';
import { useConnectionStore } from '@/store/useConnectionStore';
import { useLibraryStore } from '@/store/useLibraryStore';
import { usePlayerStore } from '@/store/usePlayerStore';
import { useUiStore } from '@/store/useUiStore';

type SearchTabSource = 'all' | 'ytmusic' | 'spotify' | 'soundcloud' | 'local';

const SOURCE_CHIPS: Array<{ id: SearchTabSource; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'ytmusic', label: 'YT Music' },
  { id: 'spotify', label: 'Spotify' },
  { id: 'soundcloud', label: 'SoundCloud' },
  { id: 'local', label: 'Local PC' },
];

const CLIENT_CACHE_TTL_MS = 20 * 60 * 1000;
const CLIENT_CACHE_MAX = 100;
const clientSearchCache = new Map<string, { result: SearchResult; expiresAt: number }>();

export function clearClientSearchCache(): void {
  clientSearchCache.clear();
}

function getClientCachedSearch(key: string): SearchResult | null {
  const entry = clientSearchCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    clientSearchCache.delete(key);
    return null;
  }
  clientSearchCache.delete(key);
  clientSearchCache.set(key, entry);
  return entry.result;
}

function setClientCachedSearch(key: string, result: SearchResult): void {
  if (clientSearchCache.has(key)) {
    clientSearchCache.delete(key);
  } else if (clientSearchCache.size >= CLIENT_CACHE_MAX) {
    const oldest = clientSearchCache.keys().next().value;
    if (oldest !== undefined) clientSearchCache.delete(oldest);
  }
  clientSearchCache.set(key, { result, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
}

interface DetectedDirectUrl {
  provider: SearchSource;
  label: string;
  isPlaylistLike: boolean;
}

function detectDirectMusicUrl(raw: string): DetectedDirectUrl | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const full = trimmed.toLowerCase();

    if (host.includes('music.youtube.com')) {
      return {
        provider: 'ytmusic',
        label: 'YouTube Music',
        isPlaylistLike: full.includes('list=') || full.includes('/playlist'),
      };
    }
    if (host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be')) {
      return {
        provider: 'youtube',
        label: 'YouTube',
        isPlaylistLike: full.includes('list=') || full.includes('/playlist'),
      };
    }
    if (host.includes('spotify.com')) {
      return {
        provider: 'spotify',
        label: 'Spotify',
        isPlaylistLike: full.includes('/playlist/') || full.includes('/album/'),
      };
    }
    if (host.includes('soundcloud.com') || host === 'snd.sc') {
      return {
        provider: 'soundcloud',
        label: 'SoundCloud',
        isPlaylistLike: full.includes('/sets/'),
      };
    }
    return {
      provider: 'url',
      label: 'Direct Link',
      isPlaylistLike: full.includes('playlist') || full.includes('list='),
    };
  } catch {
    return null;
  }
}

function mergeMultiSourceTracks(buckets: {
  ytmusic: Track[];
  soundcloud: Track[];
  spotify: Track[];
}): Track[] {
  const merged: Track[] = [];
  const pushUnique = (track: Track) => {
    if (!merged.some((existing) => isSameTrackId(existing.identifier, track.identifier))) {
      merged.push(track);
    }
  };

  // Pin top YT Music results first so fast initial results never jump under the cursor
  const ytHead = buckets.ytmusic.slice(0, 6);
  const ytTail = buckets.ytmusic.slice(6);
  for (const t of ytHead) pushUnique(t);
  for (const t of buckets.spotify.slice(0, 5)) pushUnique(t);
  for (const t of buckets.soundcloud.slice(0, 5)) pushUnique(t);
  for (const t of ytTail) pushUnique(t);
  for (const t of buckets.spotify.slice(5)) pushUnique(t);
  for (const t of buckets.soundcloud.slice(5)) pushUnique(t);

  return merged;
}

function localFileToTrack(file: LocalAudioFile): Track {
  return {
    encoded: '',
    identifier: file.id,
    title: file.title,
    author: file.artist || 'Local Audio',
    durationMs: file.durationMs,
    isStream: false,
    isSeekable: true,
    uri: null,
    artworkUrl: file.artworkUrl,
    source: 'local',
    isrc: null,
    localPath: file.relativePath,
    requester: null,
  };
}

interface SearchViewProps {
  initialQuery?: string;
}

export const SearchView: React.FC<SearchViewProps> = ({ initialQuery = '' }) => {
  const [query, setQuery] = useState(initialQuery);
  const [source, setSource] = useState<SearchTabSource>('all');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [pendingLabels, setPendingLabels] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [importingPlaylist, setImportingPlaylist] = useState(false);
  const [importedUrl, setImportedUrl] = useState<string | null>(null);

  const spotifyConfigured = useConnectionStore(
    (s) => Boolean(s.bridgeSettings?.spotifyConfigured),
  );
  const pushRoute = useUiStore((s) => s.pushRoute);

  const history = useLibraryStore((s) => s.history);
  const favorites = useLibraryStore((s) => s.favorites);
  const localFiles = useLibraryStore((s) => s.localFiles);
  const localMusicDir = useLibraryStore((s) => s.localMusicDir);
  const loadingLocal = useLibraryStore((s) => s.loadingLocal);
  const rescanningLocal = useLibraryStore((s) => s.rescanningLocal);
  const fetchLocalFiles = useLibraryStore((s) => s.fetchLocalFiles);
  const rescanLocalFiles = useLibraryStore((s) => s.rescanLocalFiles);
  const importPlaylist = useLibraryStore((s) => s.importPlaylist);

  const currentTrackId = usePlayerStore((s) => s.player.currentTrack?.identifier ?? null);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const playTracks = usePlayerStore((s) => s.playTracks);
  const prefetchTrack = usePlayerStore((s) => s.prefetchTrack);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const searchGenRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (source === 'local') {
      void fetchLocalFiles();
    }
  }, [source, fetchLocalFiles]);

  const trimmedQuery = query.trim();
  const detectedUrl = useMemo(() => detectDirectMusicUrl(trimmedQuery), [trimmedQuery]);
  const isDirectUrl = detectedUrl !== null;

  // Stage 1 (< 10ms): Instant synchronous matches from local library (favorites, local PC, history)
  const instantLibraryMatches = useMemo<Track[]>(() => {
    if (source === 'local' || isDirectUrl || trimmedQuery.length < 2) return [];
    const q = trimmedQuery.toLowerCase();
    const matches: Track[] = [];

    const pushIfMatch = (t: Track) => {
      if (matches.length >= 5) return;
      if (matches.some((existing) => isSameTrackId(existing.identifier, t.identifier))) return;
      if (source !== 'all') {
        const matchesSource =
          source === 'ytmusic'
            ? t.source === 'ytmusic' || t.source === 'youtube'
            : t.source === source;
        if (!matchesSource) return;
      }
      if (t.title.toLowerCase().includes(q) || t.author.toLowerCase().includes(q)) {
        matches.push(t);
      }
    };

    for (const fav of favorites) pushIfMatch(fav);
    if (source === 'all') {
      for (const file of localFiles) {
        if (
          file.title.toLowerCase().includes(q) ||
          file.artist.toLowerCase().includes(q) ||
          file.filename.toLowerCase().includes(q)
        ) {
          pushIfMatch(localFileToTrack(file));
        }
      }
    }
    for (const entry of history) pushIfMatch(entry);

    return matches;
  }, [source, isDirectUrl, trimmedQuery, favorites, localFiles, history]);

  const runRemoteSearch = (targetQuery: string, targetSource: SearchTabSource, urlMode: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const gen = ++searchGenRef.current;

    const effectiveSource: SearchFilterSource = urlMode ? 'url' : targetSource;
    const normalizedKey = `${effectiveSource}::${spotifyConfigured ? 'sp1' : 'sp0'}::${targetQuery
      .toLowerCase()
      .replace(/\s+/g, ' ')}`;

    if (!urlMode) {
      const cached = getClientCachedSearch(normalizedKey);
      if (cached) {
        setResult(cached);
        setError(null);
        setLoading(false);
        setPendingLabels([]);
        return;
      }
    }

    setLoading(true);
    setError(null);
    setImportedUrl(null);
    setResult((prev) => (prev && prev.source === effectiveSource ? prev : null));
    if (!urlMode && targetQuery.trim().length >= 2) {
      void apiClient.recordSearchHistory(targetQuery.trim(), targetSource).catch(() => undefined);
    }

    // Progressive multi-source fan-out for "All" mode: YT Music renders immediately,
    // while SoundCloud & configured Spotify merge in progressively without blocking.
    if (!urlMode && targetSource === 'all') {
      const buckets: { ytmusic: Track[]; soundcloud: Track[]; spotify: Track[] } = {
        ytmusic: [],
        soundcloud: [],
        spotify: [],
      };
      const errors: Record<string, string> = {};
      const activeSources: Array<{
        key: 'ytmusic' | 'soundcloud' | 'spotify';
        label: string;
        limit: number;
      }> = [
        { key: 'ytmusic', label: 'YT Music', limit: 10 },
        { key: 'soundcloud', label: 'SoundCloud', limit: 6 },
      ];
      if (spotifyConfigured) {
        activeSources.push({ key: 'spotify', label: 'Spotify', limit: 6 });
      }

      const pendingSet = new Set(activeSources.map((s) => s.label));
      setPendingLabels(Array.from(pendingSet));

      const flushProgressive = (final: boolean) => {
        if (controller.signal.aborted || gen !== searchGenRef.current) return;
        const tracks = mergeMultiSourceTracks(buckets);
        const mergedResult: SearchResult = {
          source: 'all',
          loadType: tracks.length > 0 ? 'search' : 'empty',
          tracks,
          providerErrors: Object.keys(errors).length > 0 ? { ...errors } : undefined,
        };
        setResult(mergedResult);
        setPendingLabels(Array.from(pendingSet));

        if (final) {
          setLoading(false);
          if (tracks.length > 0) {
            setClientCachedSearch(normalizedKey, mergedResult);
          } else if (Object.keys(errors).length === activeSources.length) {
            setError(Object.values(errors)[0] || 'Search failed across all sources');
          }
        }
      };

      let settledCount = 0;
      const onOneSettled = (label: string) => {
        pendingSet.delete(label);
        settledCount += 1;
        flushProgressive(settledCount >= activeSources.length);
      };

      for (const spec of activeSources) {
        void apiClient
          .search(targetQuery, spec.key, spec.limit, controller.signal)
          .then((res) => {
            if (controller.signal.aborted || gen !== searchGenRef.current) return;
            buckets[spec.key] = res.tracks;
            if (res.providerErrors) {
              Object.assign(errors, res.providerErrors);
            }
            onOneSettled(spec.label);
          })
          .catch((err) => {
            if (
              controller.signal.aborted ||
              gen !== searchGenRef.current ||
              (err instanceof DOMException && err.name === 'AbortError')
            ) {
              return;
            }
            errors[spec.key] = err instanceof Error ? err.message : `${spec.label} unavailable`;
            onOneSettled(spec.label);
          });
      }
      return;
    }

    const label = urlMode
      ? detectedUrl?.label ?? 'link'
      : SOURCE_CHIPS.find((c) => c.id === targetSource)?.label ?? targetSource;
    setPendingLabels([label]);

    void apiClient
      .search(targetQuery, effectiveSource, urlMode ? 50 : 15, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || gen !== searchGenRef.current) return;
        if (!urlMode && res.tracks.length > 0 && !res.needsSpotifyAuth) {
          setClientCachedSearch(normalizedKey, res);
        }
        setResult(res);
        setLoading(false);
        setPendingLabels([]);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          gen !== searchGenRef.current ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : 'Search failed');
        setLoading(false);
        setPendingLabels([]);
      });
  };

  // Stage 2 (Live Remote): Fast 150ms debounce + AbortController + 20m client cache
  useEffect(() => {
    if (source === 'local') return;
    if (!trimmedQuery) {
      abortRef.current?.abort();
      setResult(null);
      setError(null);
      setLoading(false);
      setPendingLabels([]);
      return;
    }

    const effectiveSource: SearchFilterSource = isDirectUrl ? 'url' : source;
    const cacheKey = `${effectiveSource}::${spotifyConfigured ? 'sp1' : 'sp0'}::${trimmedQuery
      .toLowerCase()
      .replace(/\s+/g, ' ')}`;

    if (!isDirectUrl) {
      const cached = getClientCachedSearch(cacheKey);
      if (cached) {
        abortRef.current?.abort();
        setResult(cached);
        setError(null);
        setLoading(false);
        setPendingLabels([]);
        return;
      }
    }

    abortRef.current?.abort();
    const timer = window.setTimeout(() => {
      runRemoteSearch(trimmedQuery, source, isDirectUrl);
    }, isDirectUrl ? 80 : 150);

    return () => {
      window.clearTimeout(timer);
    };
  }, [trimmedQuery, source, isDirectUrl, spotifyConfigured]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleImmediateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (source === 'local' || !trimmedQuery) return;
    runRemoteSearch(trimmedQuery, source, isDirectUrl);
  };

  const handleImportDirectPlaylist = async () => {
    if (!trimmedQuery || importingPlaylist) return;
    setImportingPlaylist(true);
    try {
      const created = await importPlaylist(trimmedQuery, result?.playlistName || undefined);
      if (created) {
        setImportedUrl(trimmedQuery);
      }
    } finally {
      setImportingPlaylist(false);
    }
  };

  const filteredLocalFiles = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return localFiles;
    return localFiles.filter(
      (f) =>
        f.title.toLowerCase().includes(q) ||
        f.artist.toLowerCase().includes(q) ||
        (f.album && f.album.toLowerCase().includes(q)) ||
        f.filename.toLowerCase().includes(q),
    );
  }, [localFiles, trimmedQuery]);

  // Deduplicate live remote results against Stage 1 instant library matches using canonical equivalence
  const dedupedRemoteTracks = useMemo(() => {
    if (!result?.tracks) return [];
    if (instantLibraryMatches.length === 0) return result.tracks;
    return result.tracks.filter(
      (t) => !instantLibraryMatches.some((local) => isSameTrackId(local.identifier, t.identifier)),
    );
  }, [result, instantLibraryMatches]);

  const handlePlayLocal = (file: LocalAudioFile, mode: 'now' | 'next' | 'end') => {
    void playTrack(localFileToTrack(file), mode);
  };

  const showSpotifyAuthPrompt =
    source === 'spotify' && !isDirectUrl && Boolean(result?.needsSpotifyAuth);
  const hasAnyRemoteResults =
    instantLibraryMatches.length > 0 || (result && result.tracks.length > 0);
  const showDirectUrlCard = isDirectUrl && result && result.tracks.length > 0;
  const canImportPlaylist = Boolean(
    isDirectUrl &&
      result &&
      (result.loadType === 'playlist' ||
        detectedUrl?.isPlaylistLike ||
        result.tracks.length > 1),
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Sticky Search Header */}
      <div className="shrink-0 border-b border-black/[0.06] px-8 pt-6 pb-4 dark:border-white/[0.08]">
        <div className="mx-auto max-w-[1060px]">
          <form onSubmit={handleImmediateSubmit} className="relative flex items-center">
            {isDirectUrl ? (
              <Link2
                size={18}
                className="pointer-events-none absolute left-4 text-emerald-600 dark:text-emerald-400"
              />
            ) : (
              <Search
                size={18}
                className="pointer-events-none absolute left-4 text-[#5A5A60] dark:text-[#A1A1AA]"
              />
            )}
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                source === 'local'
                  ? 'Filter local MP3, FLAC, WAV, OGG tracks…'
                  : 'Search songs, artists, or paste a YouTube, Spotify, or SoundCloud link…'
              }
              className="h-12 w-full rounded-full border border-black/[0.08] bg-[#F5F5F7] pl-11 pr-11 text-[14px] font-medium text-[#111111] outline-none transition placeholder:text-[#5A5A60] focus:border-black/25 focus:bg-white dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#F5F5F7] dark:placeholder:text-[#A1A1AA] dark:focus:border-white/25 dark:focus:bg-[#202024]"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  abortRef.current?.abort();
                  setQuery('');
                  setResult(null);
                  setError(null);
                  setLoading(false);
                  setPendingLabels([]);
                  setImportedUrl(null);
                  inputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="absolute right-3 flex h-7 w-7 items-center justify-center rounded-full text-[#5A5A60] hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:bg-white/[0.1] dark:hover:text-white"
              >
                <X size={15} />
              </button>
            )}
          </form>

          {/* Source Filter Pills with Shared LiquidMorphPill */}
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="tablist"
                aria-label="Music sources"
                className="inline-flex flex-wrap items-center gap-1 rounded-full bg-black/[0.045] p-1 dark:bg-white/[0.065]"
              >
                {SOURCE_CHIPS.map((chip) => {
                  const active = source === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSource(chip.id)}
                      className={`relative inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/35 ${
                        active
                          ? 'text-white dark:text-[#111111]'
                          : 'text-[#55555B] hover:text-[#111111] dark:text-[#A1A1AA] dark:hover:text-white'
                      }`}
                    >
                      {active && (
                        <LiquidMorphPill
                          layoutId="search-source-pill"
                          intensity="standard"
                          className="rounded-full bg-[#111111] shadow-xs dark:bg-[#F5F5F7]"
                        />
                      )}
                      <span className="relative z-10 inline-flex items-center gap-1.5">
                        <SourceBrandMark source={chip.id} size={13} />
                        {chip.label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {isDirectUrl && detectedUrl && source !== 'local' && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-semibold ${getSourceBadgeClass(
                    detectedUrl.provider,
                  )}`}
                >
                  <SourceBrandMark source={detectedUrl.provider} size={11} />
                  {detectedUrl.label} Link
                </span>
              )}

              {/* Progressive inline status indicator */}
              {loading && source !== 'local' && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-black/[0.045] px-2.5 py-1 text-[11.5px] font-medium text-[#55555B] dark:bg-white/[0.07] dark:text-[#A1A1AA]">
                  <Loader2 size={12} className="animate-spin" />
                  {pendingLabels.length > 0
                    ? `Searching ${pendingLabels.join(', ')}…`
                    : 'Searching…'}
                </span>
              )}
            </div>

            {source === 'local' && (
              <button
                type="button"
                disabled={rescanningLocal}
                onClick={() => void rescanLocalFiles()}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/[0.05] px-3.5 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.09] disabled:opacity-50 dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
              >
                <RefreshCw size={13} className={rescanningLocal ? 'animate-spin' : ''} />
                Rescan Folder
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Results Area */}
      <div className="rz-scroll flex-1 overflow-y-auto px-8 py-5">
        <div className="mx-auto max-w-[1060px]">
          {source === 'local' ? (
            <div className="flex flex-col gap-3">
              {/* Local directory info bar */}
              <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#F6F6F8] px-4 py-2.5 text-[12px] text-[#55555B] dark:bg-white/[0.04] dark:text-[#A1A1AA]">
                <div className="flex min-w-0 items-center gap-2">
                  <FolderOpen size={15} className="shrink-0" />
                  <span className="truncate font-mono text-[11.5px]">
                    {localMusicDir || './music'}
                  </span>
                </div>
                <span className="shrink-0 font-semibold tabular-nums">
                  {filteredLocalFiles.length}{' '}
                  {filteredLocalFiles.length === 1 ? 'track' : 'tracks'}
                </span>
              </div>

              {loadingLocal && localFiles.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-[#55555B] dark:text-[#A1A1AA]">
                  <Loader2 size={18} className="animate-spin" />
                  Loading local audio library…
                </div>
              ) : filteredLocalFiles.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
                  <HardDrive size={32} className="text-[#6E6E73]/40 dark:text-[#98989F]/40" />
                  <p className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                    {localFiles.length === 0
                      ? 'No local audio files found'
                      : 'No local tracks match your filter'}
                  </p>
                  <p className="max-w-[360px] text-[12.5px] text-[#55555B] dark:text-[#A1A1AA]">
                    Drop <code className="font-mono">.mp3</code>,{' '}
                    <code className="font-mono">.flac</code>,{' '}
                    <code className="font-mono">.wav</code>, or{' '}
                    <code className="font-mono">.ogg</code> files into your music folder and click
                    Rescan.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {filteredLocalFiles.map((file, idx) => (
                    <div
                      key={file.id}
                      className="group flex items-center gap-3 rounded-2xl px-2.5 py-2 transition hover:bg-black/[0.035] dark:hover:bg-white/[0.05]"
                    >
                      <span className="w-6 text-center text-[12px] font-medium tabular-nums text-[#55555B] dark:text-[#A1A1AA]">
                        {idx + 1}
                      </span>

                      <button
                        type="button"
                        onClick={() => handlePlayLocal(file, 'now')}
                        aria-label={`Play ${file.title} now`}
                        className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl"
                      >
                        <ArtworkImage
                          src={file.artworkUrl}
                          alt={file.title}
                          className="h-full w-full"
                          iconSize={18}
                        />
                        <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                          <Play size={16} fill="currentColor" className="translate-x-[1px]" />
                        </span>
                      </button>

                      <div
                        className="min-w-0 flex-1"
                        onDoubleClick={() => handlePlayLocal(file, 'now')}
                      >
                        <p className="truncate text-[13.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                          {file.title}
                        </p>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#55555B] dark:text-[#A1A1AA]">
                          <span className="truncate">{file.artist}</span>
                          {file.album && (
                            <>
                              <span className="opacity-40">•</span>
                              <span className="truncate">{file.album}</span>
                            </>
                          )}
                          <span className="opacity-40">•</span>
                          <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-[1px] text-[10px] font-bold uppercase dark:bg-white/[0.09]">
                            {file.format}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums opacity-75">
                            {formatFileSize(file.sizeBytes)}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handlePlayLocal(file, 'next')}
                          title="Play Next"
                          aria-label={`Play ${file.title} next`}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-[#55555B] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 focus:opacity-100 dark:text-[#A1A1AA] dark:hover:bg-white/[0.1] dark:hover:text-white"
                        >
                          <ListPlus size={15} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePlayLocal(file, 'end')}
                          title="Add to Queue"
                          aria-label={`Add ${file.title} to queue`}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-[#55555B] opacity-0 transition hover:bg-black/[0.06] hover:text-[#111111] group-hover:opacity-100 focus:opacity-100 dark:text-[#A1A1AA] dark:hover:bg-white/[0.1] dark:hover:text-white"
                        >
                          <ListEnd size={15} />
                        </button>
                        <span className="w-11 text-right text-[12px] font-medium tabular-nums text-[#55555B] dark:text-[#A1A1AA]">
                          {formatTime(file.durationMs)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : !trimmedQuery ? (
            <div className="flex flex-col items-center justify-center gap-2.5 py-24 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.045] text-[#55555B] dark:bg-white/[0.07] dark:text-[#A1A1AA]">
                {source === 'spotify' ? <SpotifyMark size={22} /> : <Search size={22} />}
              </div>
              <p className="text-[15px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                {source === 'spotify'
                  ? 'Search or paste any Spotify link'
                  : source === 'soundcloud'
                    ? 'Search SoundCloud tracks and sets'
                    : source === 'ytmusic'
                      ? 'Search YouTube Music catalog'
                      : 'Search across your music sources'}
              </p>
              <p className="max-w-[420px] text-[12.5px] leading-relaxed text-[#55555B] dark:text-[#A1A1AA]">
                {source === 'spotify' && !spotifyConfigured
                  ? 'Paste any open.spotify.com track, album, or playlist link to play or import right away. Add optional Spotify credentials in Settings → Sources for keyword search.'
                  : 'Type any song or artist, or paste a YouTube, Spotify, or SoundCloud link to play, queue, or import.'}
              </p>
              {source === 'spotify' && !spotifyConfigured && (
                <button
                  type="button"
                  onClick={() => pushRoute({ view: 'settings', section: 'sources' })}
                  className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-black/[0.08] bg-black/[0.04] px-3.5 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.08] dark:border-white/[0.1] dark:bg-white/[0.07] dark:text-[#F5F5F7] dark:hover:bg-white/[0.12]"
                >
                  <Settings size={13} />
                  Open Settings → Sources
                </button>
              )}
            </div>
          ) : showSpotifyAuthPrompt ? (
            <div className="mx-auto max-w-[560px] py-12">
              <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.06] p-5 dark:border-emerald-400/20 dark:bg-emerald-400/[0.07]">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                    <SpotifyMark size={20} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Connect Spotify for keyword search
                    </h2>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-[#424248] dark:text-[#C8C8D0]">
                      Spotify keyword search requires your own Spotify Client ID and Client Secret
                      stored locally on this PC. Pasting any{' '}
                      <code className="font-mono text-[11.5px]">open.spotify.com</code> track,
                      album, or playlist URL works without credentials.
                    </p>
                    <div className="mt-3.5 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => pushRoute({ view: 'settings', section: 'sources' })}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-4 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
                      >
                        <Settings size={13} />
                        Configure in Settings → Sources
                      </button>
                      <button
                        type="button"
                        onClick={() => setSource('all')}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-black/[0.06] px-3.5 py-1.5 text-[12px] font-semibold text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.1] dark:text-[#F5F5F7] dark:hover:bg-white/[0.16]"
                      >
                        Search All Sources
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : error && !hasAnyRemoteResults ? (
            <div className="rounded-2xl border border-rose-500/20 bg-rose-500/8 px-5 py-4 text-[13px] text-rose-700 dark:text-rose-300">
              {error}
            </div>
          ) : hasAnyRemoteResults ? (
            <div className="flex flex-col gap-5">
              {/* Direct URL Resolved Action Card (Play, Play Next, Add to Queue, Import Playlist) */}
              {showDirectUrlCard && result && (
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-black/[0.07] bg-[#F6F6F8] px-4 py-3.5 dark:border-white/[0.09] dark:bg-white/[0.045]">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl ring-1 ring-black/[0.06] dark:ring-white/[0.08]">
                      <ArtworkImage
                        src={result.tracks[0]?.artworkUrl}
                        alt={result.playlistName || result.tracks[0]?.title || 'Resolved link'}
                        className="h-full w-full"
                        iconSize={18}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-[14.5px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                          {result.loadType === 'playlist'
                            ? result.playlistName || 'Resolved Playlist'
                            : sanitizeTrackTitle(
                                result.tracks[0].title,
                                result.tracks[0].author,
                              )}
                        </p>
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-[1px] text-[10.5px] font-semibold ${getSourceBadgeClass(
                            detectedUrl?.provider ?? result.tracks[0].source,
                          )}`}
                        >
                          <SourceBrandMark
                            source={detectedUrl?.provider ?? result.tracks[0].source}
                            size={10}
                          />
                          {detectedUrl?.label ?? 'Link'}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[12px] tabular-nums text-[#55555B] dark:text-[#A1A1AA]">
                        {result.loadType === 'playlist' || result.tracks.length > 1
                          ? `${result.tracks.length} ${result.tracks.length === 1 ? 'track' : 'tracks'} ready`
                          : `${sanitizeArtistName(result.tracks[0].author)} • ${formatTime(result.tracks[0].durationMs)}`}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        result.tracks.length > 1
                          ? void playTracks(result.tracks, 'now')
                          : void playTrack(result.tracks[0], 'now')
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-4 py-1.5 text-[12.5px] font-semibold text-white transition hover:opacity-90 dark:bg-[#F5F5F7] dark:text-[#111111]"
                    >
                      <Play size={13} fill="currentColor" />
                      {result.tracks.length > 1 ? 'Play All' : 'Play'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        result.tracks.length > 1
                          ? void playTracks(result.tracks, 'next')
                          : void playTrack(result.tracks[0], 'next')
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-black/[0.06] px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.15]"
                    >
                      <ListPlus size={13} />
                      Play Next
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        result.tracks.length > 1
                          ? void playTracks(result.tracks, 'end')
                          : void playTrack(result.tracks[0], 'end')
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-black/[0.06] px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111111] transition hover:bg-black/[0.1] dark:bg-white/[0.09] dark:text-[#F5F5F7] dark:hover:bg-white/[0.15]"
                    >
                      <ListEnd size={13} />
                      Add to Queue
                    </button>
                    {canImportPlaylist && (
                      <button
                        type="button"
                        disabled={importingPlaylist || importedUrl === trimmedQuery}
                        onClick={() => void handleImportDirectPlaylist()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-black/[0.09] bg-white/80 px-3.5 py-1.5 text-[12.5px] font-semibold text-[#111111] transition hover:bg-white disabled:opacity-60 dark:border-white/[0.12] dark:bg-white/[0.08] dark:text-[#F5F5F7] dark:hover:bg-white/[0.14]"
                      >
                        {importingPlaylist ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : importedUrl === trimmedQuery ? (
                          <Check size={13} className="text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Download size={13} />
                        )}
                        {importingPlaylist
                          ? 'Importing…'
                          : importedUrl === trimmedQuery
                            ? 'Imported'
                            : 'Import Playlist'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Stage 1: Instant Library Matches (< 10ms) */}
              {instantLibraryMatches.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="px-2.5 text-[12px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                    From Your Library
                  </div>
                  <VirtualTrackList
                    items={instantLibraryMatches}
                    itemHeight={62}
                    overscan={8}
                    getKey={(track, idx) => `instant-${track.identifier}-${idx}`}
                    renderItem={(track, idx) => (
                      <div onMouseEnter={() => prefetchTrack(track)}>
                        <TrackRow
                          track={track}
                          index={idx}
                          isCurrent={isSameTrackId(currentTrackId, track.identifier)}
                          onPlayNow={() => void playTrack(track, 'now')}
                        />
                      </div>
                    )}
                  />
                </div>
              )}

              {/* Stage 2: Live Multi-Source Remote Results */}
              {dedupedRemoteTracks.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {(instantLibraryMatches.length > 0 || source === 'all') && !isDirectUrl && (
                    <div className="flex items-center justify-between px-2.5">
                      <span className="text-[12px] font-semibold text-[#55555B] dark:text-[#A1A1AA]">
                        {source === 'all'
                          ? 'Top Results'
                          : SOURCE_CHIPS.find((c) => c.id === source)?.label ?? 'Results'}
                      </span>
                      <span className="text-[11.5px] tabular-nums text-[#6E6E73] dark:text-[#8E8E96]">
                        {dedupedRemoteTracks.length}{' '}
                        {dedupedRemoteTracks.length === 1 ? 'track' : 'tracks'}
                      </span>
                    </div>
                  )}
                  <VirtualTrackList
                    items={dedupedRemoteTracks}
                    itemHeight={62}
                    overscan={8}
                    getKey={(track, idx) => `remote-${track.identifier}-${idx}`}
                    renderItem={(track, idx) => (
                      <div onMouseEnter={() => prefetchTrack(track)}>
                        <TrackRow
                          track={track}
                          index={idx}
                          isCurrent={isSameTrackId(currentTrackId, track.identifier)}
                          onPlayNow={() => void playTrack(track, 'now')}
                        />
                      </div>
                    )}
                  />
                </div>
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center gap-2.5 py-24 text-[13.5px] font-medium text-[#55555B] dark:text-[#A1A1AA]">
              <Loader2 size={18} className="animate-spin" />
              Searching{' '}
              {isDirectUrl
                ? detectedUrl?.label ?? 'direct link'
                : SOURCE_CHIPS.find((c) => c.id === source)?.label}
              …
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-1.5 py-24 text-center">
              <p className="text-[14.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                No matches found
              </p>
              <p className="text-[12.5px] text-[#55555B] dark:text-[#A1A1AA]">
                Try switching the source filter pill or refining your query.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

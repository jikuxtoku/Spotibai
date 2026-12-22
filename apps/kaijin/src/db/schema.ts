import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const profiles = sqliteTable('profiles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  avatarPath: text('avatar_path'),
  avatarColor: text('avatar_color').notNull().default('#38BDF8'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  lastUsedAt: text('last_used_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const profilePreferences = sqliteTable('profile_preferences', {
  profileId: text('profile_id')
    .primaryKey()
    .references(() => profiles.id, { onDelete: 'cascade' }),
  payloadJson: text('payload_json').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const searchHistory = sqliteTable(
  'search_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    profileId: text('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    query: text('query').notNull(),
    source: text('source').notNull().default('all'),
    searchedAt: text('searched_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_search_history_profile_recent').on(table.profileId, table.searchedAt)],
);

export const listeningHistory = sqliteTable(
  'listening_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    profileId: text('profile_id')
      .notNull()
      .default('default')
      .references(() => profiles.id, { onDelete: 'cascade' }),
    guildId: text('guild_id'),
    trackIdentifier: text('track_identifier').notNull(),
    trackEncoded: text('track_encoded').notNull(),
    title: text('title').notNull(),
    author: text('author').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    uri: text('uri'),
    artworkUrl: text('artwork_url'),
    source: text('source').notNull(),
    localPath: text('local_path'),
    requesterId: text('requester_id'),
    requesterName: text('requester_name'),
    requesterOrigin: text('requester_origin').notNull().default('app'),
    listenedMs: integer('listened_ms').notNull().default(0),
    countedPlay: integer('counted_play').notNull().default(0),
    playSessionId: text('play_session_id'),
    isLegacy: integer('is_legacy').notNull().default(0),
    playedAt: text('played_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    index('idx_history_played_at').on(table.playedAt),
    index('idx_history_identifier_played_at').on(table.trackIdentifier, table.playedAt),
    index('idx_history_author').on(table.author),
  ],
);

export const favorites = sqliteTable(
  'favorites',
  {
    profileId: text('profile_id')
      .notNull()
      .default('default')
      .references(() => profiles.id, { onDelete: 'cascade' }),
    trackIdentifier: text('track_identifier').notNull(),
    trackEncoded: text('track_encoded').notNull(),
    title: text('title').notNull(),
    author: text('author').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    uri: text('uri'),
    artworkUrl: text('artwork_url'),
    source: text('source').notNull(),
    localPath: text('local_path'),
    favoritedAt: text('favorited_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    primaryKey({ columns: [table.profileId, table.trackIdentifier] }),
    index('idx_favorites_profile_favorited').on(table.profileId, table.favoritedAt),
  ],
);

export const playlists = sqliteTable('playlists', {
  id: text('id').primaryKey(),
  profileId: text('profile_id')
    .notNull()
    .default('default')
    .references(() => profiles.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  coverUrl: text('cover_url'),
  sourceUrl: text('source_url'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const playlistTracks = sqliteTable(
  'playlist_tracks',
  {
    id: text('id').primaryKey(),
    playlistId: text('playlist_id')
      .notNull()
      .references(() => playlists.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    trackIdentifier: text('track_identifier').notNull(),
    trackEncoded: text('track_encoded').notNull(),
    title: text('title').notNull(),
    author: text('author').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    uri: text('uri'),
    artworkUrl: text('artwork_url'),
    source: text('source').notNull(),
    localPath: text('local_path'),
    addedAt: text('added_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_playlist_tracks_order').on(table.playlistId, table.position)],
);

export const eqPresets = sqliteTable('eq_presets', {
  id: text('id').primaryKey(),
  profileId: text('profile_id').references(() => profiles.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  bandsJson: text('bands_json').notNull(),
  isBuiltin: integer('is_builtin').notNull().default(0),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const guildSettings = sqliteTable('guild_settings', {
  guildId: text('guild_id').primaryKey(),
  volume: integer('volume').notNull().default(80),
  loopMode: text('loop_mode').notNull().default('off'),
  autoplay: integer('autoplay').notNull().default(1),
  stay247: integer('stay_247').notNull().default(0),
  eqPreset: text('eq_preset').notNull().default('flat'),
  eqBandsJson: text('eq_bands_json'),
  activeFiltersJson: text('active_filters_json').notNull().default('[]'),
  lastVoiceChannelId: text('last_voice_channel_id'),
  lastTextChannelId: text('last_text_channel_id'),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const queueSnapshots = sqliteTable('queue_snapshots', {
  guildId: text('guild_id').primaryKey(),
  voiceChannelId: text('voice_channel_id'),
  textChannelId: text('text_channel_id'),
  currentTrackJson: text('current_track_json'),
  upcomingJson: text('upcoming_json').notNull().default('[]'),
  previousJson: text('previous_json').notNull().default('[]'),
  positionMs: integer('position_ms').notNull().default(0),
  loopMode: text('loop_mode').notNull().default('off'),
  volume: integer('volume').notNull().default(80),
  filtersJson: text('filters_json'),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const trackVolumes = sqliteTable(
  'track_volumes',
  {
    profileId: text('profile_id')
      .notNull()
      .default('default')
      .references(() => profiles.id, { onDelete: 'cascade' }),
    trackIdentifier: text('track_identifier').notNull(),
    volume: integer('volume').notNull(),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [primaryKey({ columns: [table.profileId, table.trackIdentifier] })],
);

export const dailyMixCache = sqliteTable(
  'daily_mix_cache',
  {
    profileId: text('profile_id')
      .notNull()
      .default('default')
      .references(() => profiles.id, { onDelete: 'cascade' }),
    dateKey: text('date_key').notNull(),
    subtitle: text('subtitle').notNull(),
    seedArtistsJson: text('seed_artists_json').notNull().default('[]'),
    tracksJson: text('tracks_json').notNull().default('[]'),
    generatedAt: text('generated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [primaryKey({ columns: [table.profileId, table.dateKey] })],
);

export const localCache = sqliteTable(
  'local_cache',
  {
    cacheKey: text('cache_key').primaryKey(),
    namespace: text('namespace').notNull(),
    payloadJson: text('payload_json').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    expiresAt: integer('expires_at').notNull(),
    lastAccessedAt: integer('last_accessed_at').notNull(),
  },
  (table) => [
    index('idx_local_cache_ns_access').on(table.namespace, table.lastAccessedAt),
    index('idx_local_cache_expires').on(table.expiresAt),
  ],
);

export const spotifyMirrorCache = sqliteTable(
  'spotify_mirror_cache',
  {
    spotifyId: text('spotify_id').primaryKey(),
    isrc: text('isrc'),
    ytVideoId: text('yt_video_id').notNull(),
    confidenceScore: real('confidence_score').notNull().default(0),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    index('idx_spotify_mirror_expires').on(table.expiresAt),
  ],
);

export const schema = {
  profiles,
  profilePreferences,
  searchHistory,
  listeningHistory,
  favorites,
  playlists,
  playlistTracks,
  eqPresets,
  guildSettings,
  appSettings,
  queueSnapshots,
  trackVolumes,
  dailyMixCache,
  localCache,
  spotifyMirrorCache,
};

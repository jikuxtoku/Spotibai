export type SettingsSectionId =
  | 'playback'
  | 'shortcuts'
  | 'appearance'
  | 'desktop'
  | 'performance'
  | 'sources'
  | 'discord'
  | 'remote'
  | 'cache'
  | 'diagnostics'
  | 'about';

export type SettingsGroupId = 'player' | 'interface' | 'integrations' | 'application';

export interface SettingsNavItem {
  id: SettingsSectionId;
  group: SettingsGroupId;
  title: string;
  subtitle: string;
  keywords: string[];
}

export interface SettingsNavGroup {
  id: SettingsGroupId;
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUPS: SettingsNavGroup[] = [
  {
    id: 'player',
    label: 'Player',
    items: [
      {
        id: 'playback',
        group: 'player',
        title: 'Playback',
        subtitle: 'Queue behavior, click actions, crossfade, and audio output.',
        keywords: [
          'autoplay',
          'similar tracks',
          'double click',
          'double-click',
          'queue',
          'startup',
          'resume',
          'device change',
          'pause on device',
          'crossfade',
          'gapless',
          'loudness',
          'normalization',
          'volume',
          'ramping',
          'output',
          'this pc',
          'clear history',
          'listening history',
        ],
      },
      {
        id: 'shortcuts',
        group: 'player',
        title: 'Shortcuts',
        subtitle: 'Global keyboard shortcuts and system media keys.',
        keywords: ['hotkeys', 'keyboard', 'media keys', 'play pause', 'next', 'previous', 'mini player'],
      },
    ],
  },
  {
    id: 'interface',
    label: 'Interface',
    items: [
      {
        id: 'appearance',
        group: 'interface',
        title: 'Appearance',
        subtitle: 'Theme presets, frosted acrylic glass, and dynamic album-art tint.',
        keywords: [
          'theme',
          'light',
          'dark',
          'frosted',
          'glass',
          'acrylic',
          'opacity',
          'blur',
          'tint',
          'ambient',
          'performance mode',
        ],
      },
      {
        id: 'desktop',
        group: 'interface',
        title: 'Desktop & Tray',
        subtitle: 'Low-power gaming mode, system tray behavior, and local music folder.',
        keywords: [
          'gaming',
          'gaming mode',
          'low power',
          'alt tab',
          'tray',
          'minimize',
          'start minimized',
          'background',
          'keep backend',
          'music folder',
          'local files',
          'rescan',
          'profile',
          'profiles',
          'picker',
          'startup',
          'multi-user',
          'who is listening',
        ],
      },
      {
        id: 'performance',
        group: 'interface',
        title: 'Performance',
        subtitle: 'Efficiency Mode, gaming FPS protection, and GPU/CPU budget.',
        keywords: [
          'efficiency',
          'efficiency mode',
          'performance',
          'performance mode',
          'battery',
          'power saver',
          'gpu',
          'cpu',
          'fps',
          'low power',
          'fullscreen',
          'valorant',
        ],
      },
    ],
  },
  {
    id: 'integrations',
    label: 'Integrations',
    items: [
      {
        id: 'sources',
        group: 'integrations',
        title: 'Sources',
        subtitle: 'YouTube Music, Spotify credentials, SoundCloud discovery, and audio engine updates.',
        keywords: [
          'sources',
          'youtube',
          'yt music',
          'youtubei',
          'spotify',
          'client id',
          'client secret',
          'oauth',
          'soundcloud',
          'yt-dlp',
          'ytdlp',
          'audio engine',
          'update',
          'fallback',
        ],
      },
      {
        id: 'discord',
        group: 'integrations',
        title: 'Discord Rich Presence',
        subtitle: 'Show your live song, album art, and progress bar on Discord.',
        keywords: [
          'discord',
          'rich presence',
          'rpc',
          'status',
          'listening',
          'playing',
          'activity',
          'profile',
        ],
      },
      {
        id: 'remote',
        group: 'integrations',
        title: 'Remote & Bridge',
        subtitle: 'Local bridge connection and LAN phone remote.',
        keywords: [
          'bridge',
          'kaijin',
          'token',
          'url',
          'lan',
          'phone',
          'qr',
          'remote',
          'restart backend',
        ],
      },
    ],
  },
  {
    id: 'application',
    label: 'Application',
    items: [
      {
        id: 'cache',
        group: 'application',
        title: 'Cache & Storage',
        subtitle: 'Storage breakdown, local audio cache, LRU limit, and history cleanup.',
        keywords: [
          'cache',
          'storage',
          'disk',
          'folder',
          'clear cache',
          'max cache',
          'size',
          'limit',
          'cached songs',
          'offline',
          'clear history',
          'listening history',
        ],
      },
      {
        id: 'diagnostics',
        group: 'application',
        title: 'Diagnostics',
        subtitle: 'Live audio engine health, stream pipeline telemetry, and recent logs.',
        keywords: [
          'diagnostics',
          'health',
          'logs',
          'engine',
          'youtubei',
          'yt-dlp',
          'ping',
          'pipeline',
          'errors',
          'codec',
        ],
      },
      {
        id: 'about',
        group: 'application',
        title: 'About',
        subtitle: 'Spotibai desktop client and in-process audio engine details.',
        keywords: ['about', 'version', 'spotibai', 'kaijin', 'electron', 'youtubei', 'yt-dlp'],
      },
    ],
  },
];

export const ALL_SETTINGS_ITEMS: SettingsNavItem[] = SETTINGS_NAV_GROUPS.flatMap((g) => g.items);

export function filterSettingsNav(query: string): SettingsNavGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return SETTINGS_NAV_GROUPS;

  const terms = q.split(/\s+/).filter(Boolean);
  const filtered: SettingsNavGroup[] = [];

  for (const group of SETTINGS_NAV_GROUPS) {
    const matchedItems = group.items.filter((item) => {
      const haystack = `${group.label} ${item.title} ${item.subtitle} ${item.keywords.join(' ')}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    if (matchedItems.length > 0) {
      filtered.push({
        ...group,
        items: matchedItems,
      });
    }
  }

  return filtered;
}

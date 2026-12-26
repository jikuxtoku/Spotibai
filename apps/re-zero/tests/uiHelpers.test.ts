import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeArtistName,
  sanitizeDailyMixSubtitle,
  sanitizeTrackTitle,
  stripEmojis,
} from '@kaijin-re-zero/shared';
import {
  getArtworkCandidates,
  isYoutubePlaceholderImage,
} from '../src/lib/artwork.js';
import {
  DEFAULT_PASTEL_THEME,
  buildPlayerWashBackground,
} from '../src/lib/colorExtractor.js';
import { computeNextScrollStep } from '../src/hooks/useSmoothHorizontalScroll.js';

const BRIDGE_URL = 'http://127.0.0.1:3456';
const BRIDGE_TOKEN = 'test-token';

test('sanitizeArtistName strips YouTube channel noise and handles empty input', () => {
  assert.equal(sanitizeArtistName('YOASOBI - Topic'), 'YOASOBI');
  assert.equal(sanitizeArtistName('TheWeekndVEVO'), 'TheWeeknd');
  assert.equal(sanitizeArtistName('Ado - Official Music Channel'), 'Ado');
  assert.equal(sanitizeArtistName('Official HIGE DANdism (Official)'), 'Official HIGE DANdism');
  assert.equal(sanitizeArtistName('   '), 'Unknown Artist');
  assert.equal(sanitizeArtistName(null), 'Unknown Artist');
  // Idempotent
  assert.equal(sanitizeArtistName(sanitizeArtistName('YOASOBI - Topic')), 'YOASOBI');
});

test('sanitizeTrackTitle strips video clutter tags and redundant artist prefixes', () => {
  assert.equal(
    sanitizeTrackTitle('YOASOBI - Idol (Official Music Video) [4K]', 'YOASOBI - Topic'),
    'Idol',
  );
  assert.equal(
    sanitizeTrackTitle('Blinding Lights (Official Audio)', 'The Weeknd'),
    'Blinding Lights',
  );
  assert.equal(
    sanitizeTrackTitle('Kick Back 【Official MV】 | Lyrics', 'Kenshi Yonezu'),
    'Kick Back',
  );
  assert.equal(sanitizeTrackTitle('  Clean Title  ', 'Artist'), 'Clean Title');
  assert.equal(sanitizeTrackTitle('', 'Artist'), '');
  assert.equal(sanitizeTrackTitle(undefined, 'Artist'), '');
  // Idempotent
  const once = sanitizeTrackTitle('Ado - Show (Official Video)', 'Ado - Topic');
  assert.equal(sanitizeTrackTitle(once, 'Ado - Topic'), once);
});

test('sanitizeDailyMixSubtitle formats deduplicated seed artists and cleans fallback subtitles', () => {
  assert.equal(
    sanitizeDailyMixSubtitle(
      'Featuring YOASOBI - Topic, Ado - Topic and more',
      ['YOASOBI - Topic', 'yoasobi', 'Ado - Topic', 'Kenshi Yonezu - Official', 'Eve'],
    ),
    'Featuring YOASOBI, Ado, Kenshi Yonezu and more',
  );
  assert.equal(
    sanitizeDailyMixSubtitle(undefined, ['Artist A - Topic', 'Artist B VEVO']),
    'Featuring Artist A, Artist B',
  );
  assert.equal(
    sanitizeDailyMixSubtitle('Featuring Porter Robinson - Topic, Madeon VEVO'),
    'Featuring Porter Robinson, Madeon',
  );
  assert.equal(sanitizeDailyMixSubtitle(null, []), '');
});

test('getArtworkCandidates expands i.ytimg.com thumbnails into ordered quality candidates', () => {
  const candidates = getArtworkCandidates(
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    BRIDGE_URL,
    BRIDGE_TOKEN,
  );
  assert.deepEqual(candidates, [
    { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg', cropLetterbox: true },
    { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', cropLetterbox: true },
  ]);
});

test('getArtworkCandidates preserves non-ytimg, Google artwork, and local bridge URLs without cropping', () => {
  assert.deepEqual(
    getArtworkCandidates(
      'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj',
      BRIDGE_URL,
      BRIDGE_TOKEN,
    ),
    [{ url: 'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj', cropLetterbox: false }],
  );

  assert.deepEqual(
    getArtworkCandidates(
      'https://yt3.ggpht.com/channel-art=s800',
      BRIDGE_URL,
      BRIDGE_TOKEN,
    ),
    [{ url: 'https://yt3.ggpht.com/channel-art=s800', cropLetterbox: false }],
  );

  assert.deepEqual(
    getArtworkCandidates(
      'https://i.scdn.co/image/ab67616d0000b273123456',
      BRIDGE_URL,
      BRIDGE_TOKEN,
    ),
    [{ url: 'https://i.scdn.co/image/ab67616d0000b273123456', cropLetterbox: false }],
  );

  assert.deepEqual(
    getArtworkCandidates('/api/local/artwork/track-42', BRIDGE_URL, BRIDGE_TOKEN),
    [{ url: 'http://127.0.0.1:3456/api/local/artwork/track-42?token=test-token', cropLetterbox: false }],
  );

  assert.deepEqual(getArtworkCandidates(null, BRIDGE_URL, BRIDGE_TOKEN), []);
  assert.deepEqual(getArtworkCandidates('   ', BRIDGE_URL, BRIDGE_TOKEN), []);
});

test('isYoutubePlaceholderImage detects 120x90 and smaller placeholder images', () => {
  assert.equal(isYoutubePlaceholderImage(120, 90), true);
  assert.equal(isYoutubePlaceholderImage(0, 0), true);
  assert.equal(isYoutubePlaceholderImage(100, 75), true);
  assert.equal(isYoutubePlaceholderImage(480, 360), false);
  assert.equal(isYoutubePlaceholderImage(1280, 720), false);
  assert.equal(isYoutubePlaceholderImage(121, 90), false);
  assert.equal(isYoutubePlaceholderImage(120, 91), false);
});

test('getArtworkCandidates preserves signed original YouTube URL and cascades via fallbackVideoId', () => {
  const signedUrl = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg?sqp=-oaymwEc';
  const withSigned = getArtworkCandidates(signedUrl, BRIDGE_URL, BRIDGE_TOKEN);
  assert.equal(withSigned.length, 3);
  assert.equal(withSigned[0].url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg');
  assert.equal(withSigned[2].url, signedUrl);

  const fromFallbackId = getArtworkCandidates(null, BRIDGE_URL, BRIDGE_TOKEN, 'dQw4w9WgXcQ');
  assert.equal(fromFallbackId.length, 2);
  assert.equal(fromFallbackId[0].url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg');

  const googleWithFallback = getArtworkCandidates(
    'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj',
    BRIDGE_URL,
    BRIDGE_TOKEN,
    'dQw4w9WgXcQ',
  );
  assert.equal(googleWithFallback.length, 3);
  assert.equal(googleWithFallback[0].url, 'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj');
  assert.equal(googleWithFallback[1].url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg');
});

test('buildPlayerWashBackground produces valid layered CSS without nested linear-gradient()', () => {
  for (const dark of [true, false]) {
    const bg = buildPlayerWashBackground(DEFAULT_PASTEL_THEME, dark);
    assert.ok(bg.includes('linear-gradient('), 'Expected CSS linear-gradient layers');
    // Must NOT nest linear-gradient inside another linear-gradient() argument list
    assert.ok(
      !/linear-gradient\([^)]*linear-gradient\(/.test(bg),
      `Invalid nested linear-gradient in: ${bg}`,
    );
    const layers = bg.split(/\),\s*linear-gradient\(/);
    assert.equal(layers.length, 2, `Expected 2 valid comma-separated gradient layers, got: ${bg}`);
  }
});

test('stripEmojis strips Unicode and custom colon/angle emoji syntax cleanly', () => {
  assert.equal(stripEmojis('Starry Night 🌉'), 'Starry Night');
  assert.equal(stripEmojis('🔥 Chill Mix ✨ 100% 🎵'), 'Chill Mix 100%');
  assert.equal(stripEmojis('Party <:party_parrot:1234567890> Time <a:dance:987654321>'), 'Party Time');
  assert.equal(stripEmojis('1️⃣ First 2️⃣ Second'), 'First Second');
  assert.equal(stripEmojis('Clean Title — Artist'), 'Clean Title — Artist');
});

test('computeNextScrollStep converges smoothly and snaps within 0.5px', () => {
  let pos = 0;
  const target = 400;
  let steps = 0;
  let done = false;
  while (!done && steps < 120) {
    const res = computeNextScrollStep(pos, target, 16.67);
    assert.ok(res.next > pos, 'should move monotonically toward target');
    pos = res.next;
    done = res.done;
    steps += 1;
  }
  assert.equal(done, true);
  assert.equal(pos, target);
  assert.ok(steps > 3 && steps < 60, `expected smooth multi-frame glide, got ${steps} steps`);
});

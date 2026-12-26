import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getArtworkCandidates } from '../src/lib/artwork.js';

const BRIDGE_URL = 'http://127.0.0.1:3456';
const BRIDGE_TOKEN = 'test-token';

describe('artworkSizing', () => {
  it('rewrites Google artwork dimensions cleanly per sizeHint with original fallback', () => {
    const src = 'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj';

    const thumb = getArtworkCandidates(src, BRIDGE_URL, BRIDGE_TOKEN, null, 'thumb');
    assert.equal(thumb[0]?.url, 'https://lh3.googleusercontent.com/abc123=w120-h120-l90-rj');
    assert.equal(thumb[1]?.url, src);

    const card = getArtworkCandidates(src, BRIDGE_URL, BRIDGE_TOKEN, null, 'card');
    assert.equal(card[0]?.url, 'https://lh3.googleusercontent.com/abc123=w280-h280-l90-rj');

    const hero = getArtworkCandidates(src, BRIDGE_URL, BRIDGE_TOKEN, null, 'hero');
    assert.equal(hero[0]?.url, 'https://lh3.googleusercontent.com/abc123=w544-h544-l90-rj');
  });

  it('rewrites yt3.ggpht.com =s800 suffixes for thumb avatars', () => {
    const avatar = 'https://yt3.ggpht.com/channel-art=s800';
    const thumb = getArtworkCandidates(avatar, BRIDGE_URL, BRIDGE_TOKEN, null, 'thumb');
    assert.equal(thumb[0]?.url, 'https://yt3.ggpht.com/channel-art=w120-h120-l90-rj');
    assert.equal(thumb[1]?.url, avatar);
  });

  it('starts i.ytimg.com thumb cascade at mqdefault.jpg instead of maxresdefault.jpg', () => {
    const yt = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg';
    const thumb = getArtworkCandidates(yt, BRIDGE_URL, BRIDGE_TOKEN, null, 'thumb');
    assert.equal(thumb[0]?.url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
    assert.equal(thumb[0]?.cropLetterbox, false);
    assert.equal(thumb[1]?.url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    assert.equal(thumb[1]?.cropLetterbox, true);

    const card = getArtworkCandidates(yt, BRIDGE_URL, BRIDGE_TOKEN, null, 'card');
    assert.equal(card[0]?.url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
    assert.equal(card.some((c) => c.url.includes('maxresdefault')), false);

    const hero = getArtworkCandidates(yt, BRIDGE_URL, BRIDGE_TOKEN, null, 'hero');
    assert.equal(hero[0]?.url, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg');
  });
});

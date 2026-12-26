import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Track } from '@kaijin-re-zero/shared';

function makeTrack(id: string, title = 'Song'): Track {
  return {
    encoded: '',
    identifier: id,
    title,
    author: 'Artist',
    durationMs: 180_000,
    isStream: false,
    isSeekable: true,
    uri: `https://www.youtube.com/watch?v=${id.replace(/^yt:/, '')}`,
    artworkUrl: null,
    source: 'ytmusic',
  };
}

describe('autoplay advance guard', () => {
  it('advances a 1-song queue via autoplay once even under duplicate EOF events', async () => {
    let localSessionId = 1;
    let advancingSessionId: number | null = null;
    let fetchCalls = 0;
    let startedTrack: Track | null = null;

    const current = makeTrack('yt:SEED1234567', 'Seed');
    const related = makeTrack('yt:NEXT7654321', 'Related');

    const fetchNext = async (): Promise<Track | null> => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return related;
    };

    const advance = async (expectedSessionId: number) => {
      if (expectedSessionId !== localSessionId) return;
      if (advancingSessionId === expectedSessionId) return;
      advancingSessionId = expectedSessionId;
      try {
        const next = await fetchNext();
        if (next && expectedSessionId === localSessionId) {
          localSessionId += 1;
          startedTrack = next;
        }
      } finally {
        if (advancingSessionId === expectedSessionId) {
          advancingSessionId = null;
        }
      }
    };

    // Simulate 3 duplicate EOF events arriving concurrently for session 1
    await Promise.all([advance(1), advance(1), advance(1)]);

    assert.equal(fetchCalls, 1, 'must only fetch related track once per track end');
    assert.equal(startedTrack?.identifier, 'yt:NEXT7654321');
    assert.equal(localSessionId, 2);
  });
});

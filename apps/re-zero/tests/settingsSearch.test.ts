import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterSettingsNav } from '../src/lib/settingsSearch.js';

describe('filterSettingsNav', () => {
  it('returns all 4 groups when query is empty', () => {
    const groups = filterSettingsNav('');
    assert.equal(groups.length, 4);
    assert.deepEqual(
      groups.map((g) => g.label),
      ['Player', 'Interface', 'Integrations', 'Application'],
    );
  });

  it('matches settings by keyword across sections', () => {
    const crossfade = filterSettingsNav('crossfade');
    assert.equal(crossfade.length, 1);
    assert.equal(crossfade[0]?.items[0]?.id, 'playback');

    const remote = filterSettingsNav('remote');
    assert.equal(remote.length, 1);
    assert.equal(remote[0]?.items[0]?.id, 'remote');

    const cache = filterSettingsNav('cache');
    assert.equal(cache.length, 1);
    assert.equal(cache[0]?.items[0]?.id, 'cache');

    const gaming = filterSettingsNav('gaming');
    assert.equal(gaming.length, 1);
    assert.equal(gaming[0]?.items[0]?.id, 'desktop');

    const historyIds = filterSettingsNav('clear history').flatMap((g) => g.items.map((i) => i.id));
    assert.ok(historyIds.includes('playback'));
    assert.ok(historyIds.includes('cache'));

    for (const kw of ['discord', 'rich presence', 'rpc', 'status']) {
      const matches = filterSettingsNav(kw).flatMap((g) => g.items.map((i) => i.id));
      assert.ok(matches.includes('discord'), `expected "${kw}" to match discord section`);
    }
  });

  it('returns empty array for unmatched queries', () => {
    assert.deepEqual(filterSettingsNav('zzzz-nonexistent-setting'), []);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeEfficiencyState } from '../electron/efficiencyMath.js';
import { filterSettingsNav } from '../src/lib/settingsSearch.js';

describe('efficiencyMode', () => {
  it('honors manual off and manual on across system signals', () => {
    const off = computeEfficiencyState({
      mode: 'off',
      onBattery: true,
      powerSaver: true,
      fullscreenGame: true,
      windowFocused: false,
      windowVisible: false,
    });
    assert.equal(off.active, false);
    assert.equal(off.reason, 'inactive');

    const on = computeEfficiencyState({
      mode: 'on',
      onBattery: false,
      powerSaver: false,
      fullscreenGame: false,
      windowFocused: true,
      windowVisible: true,
    });
    assert.equal(on.active, true);
    assert.equal(on.reason, 'manual');
  });

  it('activates automatically for battery, power saver, fullscreen game, unfocused, or hidden', () => {
    const base = {
      mode: 'auto' as const,
      onBattery: false,
      powerSaver: false,
      fullscreenGame: false,
      windowFocused: true,
      windowVisible: true,
    };

    assert.equal(computeEfficiencyState(base).active, false);

    assert.equal(computeEfficiencyState({ ...base, onBattery: true }).reason, 'battery');
    assert.equal(computeEfficiencyState({ ...base, powerSaver: true }).reason, 'power-saver');
    assert.equal(computeEfficiencyState({ ...base, windowFocused: false }).reason, 'unfocused');
    assert.equal(
      computeEfficiencyState({ ...base, windowFocused: false, fullscreenGame: true }).reason,
      'fullscreen-game',
    );
    assert.equal(computeEfficiencyState({ ...base, windowVisible: false }).reason, 'unfocused');
    assert.equal(
      computeEfficiencyState({ ...base, windowVisible: false, fullscreenGame: true }).reason,
      'fullscreen-game',
    );
  });

  it('exposes Performance section when searching efficiency in Settings', () => {
    const hits = filterSettingsNav('efficiency').flatMap((g) => g.items.map((i) => i.id));
    assert.ok(hits.includes('performance'));
  });
});

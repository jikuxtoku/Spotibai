import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface TelemetrySample {
  cycle: number;
  elapsedSec: number;
  jsHeapMb: number;
  domNodes: number;
  cdpListeners: number;
  activeListeners: number;
  activeRafLoops: number;
  liveAudioNodes: number;
  activeYtDlpProcesses: number;
  osYtDlpProcesses: number;
}

function parseArgInt(name: string, envKey: string, fallback: number): number {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (found) {
    const val = Number.parseInt(found.slice(prefix.length), 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  const envVal = process.env[envKey];
  if (envVal) {
    const val = Number.parseInt(envVal, 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return fallback;
}

function resolveElectronExecutable(): string {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(REPO_ROOT, 'apps', 're-zero', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Electron executable not found in node_modules. Run `npm install` first.');
}

function countWindowsProcesses(nameWithoutExe: string): number {
  if (process.platform !== 'win32') return 0;
  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-Process -Name '${nameWithoutExe}' -ErrorAction SilentlyContinue | Measure-Object).Count`,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const parsed = Number.parseInt((res.stdout || '').trim(), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function main(): Promise<void> {
  const totalCycles = parseArgInt('cycles', 'STRESS_CYCLES', 1000);
  const sampleEvery = parseArgInt('sample-every', 'STRESS_SAMPLE_EVERY', 100);
  const electronExe = resolveElectronExecutable();
  const appEntry = path.join(REPO_ROOT, 'apps', 're-zero');

  // Verify renderer & electron dist are built
  if (
    !fs.existsSync(path.join(appEntry, 'dist', 'index.html')) ||
    !fs.existsSync(path.join(appEntry, 'dist-electron', 'main.cjs'))
  ) {
    throw new Error('App build missing. Run `npm run build` before `npm run stress`.');
  }

  const tempPortableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-stress-'));

  console.log(`\n=== Spotibai Automated Memory-Leak & Process Stress Test ===`);
  console.log(`Cycles:        ${totalCycles} (sampling every ${sampleEvery})`);
  console.log(`Electron:      ${electronExe}`);
  console.log(`Isolated Dir:  ${tempPortableDir}\n`);

  const startedAt = Date.now();
  const samples: TelemetrySample[] = [];

  const electronApp = await electron.launch({
    executablePath: electronExe,
    args: [appEntry, '--js-flags=--expose-gc'],
    env: {
      ...process.env,
      SPOTIBAI_STRESS_MODE: '1',
      SPOTIBAI_PORTABLE_DIR: tempPortableDir,
    },
  });

  try {
    const page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1500);

    // Create CDP session for forced GC + DOM counters
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.enable');

    const collectSample = async (cycle: number): Promise<TelemetrySample> => {
      // Force GC twice to flush weak refs & detached wrappers
      await cdp.send('HeapProfiler.collectGarbage');
      await page.evaluate(() => {
        const w = window as unknown as { gc?: () => void };
        if (typeof w.gc === 'function') {
          w.gc();
          w.gc();
        }
      });
      await page.waitForTimeout(60);

      const domCounters = (await cdp.send('Memory.getDOMCounters')) as {
        documents: number;
        nodes: number;
        jsEventListeners: number;
      };

      const telemetry = await page.evaluate(async () => {
        const fn = (window as unknown as {
          __spotibaiTelemetry?: () => {
            activeListeners: number;
            activeRafLoops: number;
            liveAudioNodes: number;
            jsHeapUsedBytes: number;
          };
        }).__spotibaiTelemetry;
        const base = fn
          ? fn()
          : {
              activeListeners: 0,
              activeRafLoops: 0,
              liveAudioNodes: 0,
              jsHeapUsedBytes:
                (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
                  ?.usedJSHeapSize ?? 0,
            };
        let activeYtDlp = 0;
        try {
          const st = await (
            window as unknown as {
              reZero?: { audioSource?: { getStatus?: () => Promise<{ activeYtDlpProcesses?: number }> } };
            }
          ).reZero?.audioSource?.getStatus?.();
          if (typeof st?.activeYtDlpProcesses === 'number') {
            activeYtDlp = st.activeYtDlpProcesses;
          }
        } catch {
          // Ignore
        }
        return { ...base, activeYtDlp };
      });

      const osYtDlpProcesses = countWindowsProcesses('yt-dlp');

      const sample: TelemetrySample = {
        cycle,
        elapsedSec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
        jsHeapMb: Math.round((telemetry.jsHeapUsedBytes / (1024 * 1024)) * 100) / 100,
        domNodes: domCounters.nodes,
        cdpListeners: domCounters.jsEventListeners,
        activeListeners: telemetry.activeListeners,
        activeRafLoops: telemetry.activeRafLoops,
        liveAudioNodes: telemetry.liveAudioNodes,
        activeYtDlpProcesses: telemetry.activeYtDlp,
        osYtDlpProcesses,
      };
      samples.push(sample);

      console.log(
        `[cycle ${String(cycle).padStart(4, ' ')}] heap=${sample.jsHeapMb.toFixed(2)}MB  dom=${sample.domNodes}  listeners=${sample.cdpListeners}(hook:${sample.activeListeners})  raf=${sample.activeRafLoops}  audioNodes=${sample.liveAudioNodes}  ytDlp=${sample.activeYtDlpProcesses}(os:${sample.osYtDlpProcesses})`,
      );
      return sample;
    };

    // Baseline sample (cycle 0)
    await collectSample(0);

    // High-risk stress actions rotated rapidly across cycles
    for (let cycle = 1; cycle <= totalCycles; cycle += 1) {
      const actionIdx = cycle % 6;

      if (actionIdx === 1) {
        // 1. Open/close EQ & Speed popover, switch tabs, fire wheel event on Speed ruler
        const eqBtn = page.locator('button[title*="Equalizer"], button[aria-label*="Equalizer"]').first();
        if (await eqBtn.isVisible().catch(() => false)) {
          await eqBtn.click({ force: true }).catch(() => {});
          const speedTab = page.getByRole('button', { name: /Speed & FX/i }).first();
          if (await speedTab.isVisible().catch(() => false)) {
            await speedTab.click({ force: true }).catch(() => {});
            const ruler = page.locator('[aria-label*="Speed"], [role="slider"]').first();
            if (await ruler.isVisible().catch(() => false)) {
              await ruler
                .dispatchEvent('wheel', { deltaY: cycle % 2 === 0 ? 40 : -40 })
                .catch(() => {});
            }
          }
          const eqTab = page.getByRole('button', { name: /^EQ$/i }).first();
          if (await eqTab.isVisible().catch(() => false)) {
            await eqTab.click({ force: true }).catch(() => {});
          }
          await page.keyboard.press('Escape').catch(() => {});
        }
      } else if (actionIdx === 2) {
        // 2. Navigate to Settings & morph between Settings sections (including Sources) + textures
        const settingsBtn = page
          .locator('button[aria-label="Settings"], button[title="Settings"]')
          .first();
        if (await settingsBtn.isVisible().catch(() => false)) {
          await settingsBtn.click({ force: true }).catch(() => {});
          const sectionNames = ['Appearance', 'Playback', 'Sources', 'Cache & Storage', 'Diagnostics'];
          const pick = sectionNames[(cycle >> 1) % sectionNames.length];
          const secBtn = page.getByRole('button', { name: pick, exact: true }).first();
          if (await secBtn.isVisible().catch(() => false)) {
            await secBtn.click({ force: true }).catch(() => {});
          }
          if (pick === 'Appearance') {
            const texNames = ['Film Grain', 'Topographic', 'Fabric', 'None'];
            const texBtn = page
              .getByRole('button', { name: texNames[cycle % texNames.length] })
              .first();
            if (await texBtn.isVisible().catch(() => false)) {
              await texBtn.click({ force: true }).catch(() => {});
            }
          }
        }
      } else if (actionIdx === 3) {
        // 3. Navigate Home <-> Search <-> Library (LiquidMorph view switches)
        const navLabels = ['Home', 'Search', 'Library'];
        const target = navLabels[cycle % navLabels.length];
        const navBtn = page
          .locator(`button[aria-label="${target}"], button[title="${target}"]`)
          .first();
        if (await navBtn.isVisible().catch(() => false)) {
          await navBtn.click({ force: true }).catch(() => {});
        }
      } else if (actionIdx === 4) {
        // 4. Open & close Command Palette (Ctrl+K) + Queue Drawer
        await page.keyboard.press('Control+k').catch(() => {});
        await page.keyboard.press('Escape').catch(() => {});
        const queueBtn = page
          .locator('button[aria-label*="Queue"], button[title*="Queue"]')
          .first();
        if (await queueBtn.isVisible().catch(() => false)) {
          await queueBtn.click({ force: true }).catch(() => {});
          await queueBtn.click({ force: true }).catch(() => {});
        }
      } else if (actionIdx === 5) {
        // 5. Open & close right-click context menu on a track (if visible)
        const homeBtn = page.locator('button[aria-label="Home"], button[title="Home"]').first();
        if (await homeBtn.isVisible().catch(() => false)) {
          await homeBtn.click({ force: true }).catch(() => {});
        }
        const trackCard = page.locator('[data-track-card], [role="listitem"]').first();
        if (await trackCard.isVisible().catch(() => false)) {
          await trackCard.click({ button: 'right', force: true }).catch(() => {});
          await page.keyboard.press('Escape').catch(() => {});
        }
      } else {
        // 6. Exercise playback controls (next/prev shortcuts & state transitions)
        const nextBtn = page
          .locator('button[aria-label*="Next"], button[title*="Next"]')
          .first();
        if (await nextBtn.isVisible().catch(() => false)) {
          await nextBtn.click({ force: true }).catch(() => {});
        }
      }

      if (cycle % sampleEvery === 0 || cycle === totalCycles) {
        await collectSample(cycle);
      }
    }

    // Dedicated Multi-User Profile rapid switch stress phase (55 switches)
    const profileSwitchCount = parseArgInt('profile-switches', 'STRESS_PROFILE_SWITCHES', 55);
    console.log(`\nRunning rapid profile switch stress phase (${profileSwitchCount} switches)...`);
    const profileSwitchOk = await page.evaluate(async (switches: number) => {
      const api = (
        window as unknown as {
          reZero?: {
            profiles?: {
              list: () => Promise<{ profiles: Array<{ id: string }>; activeProfileId: string }>;
              create: (input: { name: string; avatarColor?: string }) => Promise<{
                profile: { id: string };
              }>;
              switch: (id: string) => Promise<{ activeProfileId: string }>;
            };
          };
        }
      ).reZero?.profiles;
      if (!api) return false;
      const initial = await api.list();
      const idA = initial.activeProfileId || initial.profiles[0]?.id;
      const created = await api.create({ name: 'Stress Listener B', avatarColor: '#F472B6' });
      const idB = created.profile.id;
      for (let i = 0; i < switches; i += 1) {
        const target = i % 2 === 0 ? idB : idA;
        await api.switch(target);
      }
      return true;
    }, profileSwitchCount);
    console.log(`Profile switch phase: ${profileSwitchOk ? 'COMPLETED' : 'SKIPPED'}`);
    await collectSample(totalCycles + profileSwitchCount);

    // Evaluate trend after warm-up (compare cycle >= sampleEvery to final cycle)
    const warmup = samples.length >= 2 ? samples[1] : samples[0];
    const final = samples[samples.length - 1];
    const heapDeltaMb = Math.round((final.jsHeapMb - warmup.jsHeapMb) * 100) / 100;
    const domDelta = final.domNodes - warmup.domNodes;
    const listenerDelta = final.cdpListeners - warmup.cdpListeners;
    const maxRafLoops = Math.max(...samples.map((s) => s.activeRafLoops));
    const maxAudioNodes = Math.max(...samples.map((s) => s.liveAudioNodes));
    const maxActiveYtDlp = Math.max(...samples.map((s) => s.activeYtDlpProcesses));
    const finalOsYtDlp = final.osYtDlpProcesses;
    const osJavaProcesses = countWindowsProcesses('java');

    const passed =
      heapDeltaMb <= 25 &&
      domDelta <= 1500 &&
      final.activeRafLoops <= 8 &&
      final.activeYtDlpProcesses === 0 &&
      finalOsYtDlp === 0 &&
      osJavaProcesses === 0;

    const report = {
      timestamp: new Date().toISOString(),
      totalCycles,
      sampleEvery,
      passed,
      summary: {
        warmupCycle: warmup.cycle,
        finalCycle: final.cycle,
        warmupHeapMb: warmup.jsHeapMb,
        finalHeapMb: final.jsHeapMb,
        heapDeltaMb,
        warmupDomNodes: warmup.domNodes,
        finalDomNodes: final.domNodes,
        domDelta,
        listenerDelta,
        maxRafLoops,
        maxAudioNodes,
        maxActiveYtDlpProcesses: maxActiveYtDlp,
        finalOsYtDlpProcesses: finalOsYtDlp,
        osJavaProcesses,
      },
      samples,
    };

    const docsDir = path.join(REPO_ROOT, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(
      path.join(docsDir, 'stress-test-results.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    );

    const mdLines = [
      '# Spotibai Memory-Leak & Process Stress Test Results',
      '',
      `- **Date:** ${report.timestamp}`,
      `- **Total Cycles:** ${totalCycles} (sampled every ${sampleEvery} cycles with forced GC)`,
      `- **Status:** ${passed ? 'PASS (Flat memory trend after GC, 0 leaked processes)' : 'FAIL (Potential leak detected)'}`,
      `- **JS Heap (warm-up → final):** ${warmup.jsHeapMb.toFixed(2)} MB → ${final.jsHeapMb.toFixed(2)} MB (Δ ${heapDeltaMb >= 0 ? '+' : ''}${heapDeltaMb.toFixed(2)} MB)`,
      `- **DOM Nodes (warm-up → final):** ${warmup.domNodes} → ${final.domNodes} (Δ ${domDelta >= 0 ? '+' : ''}${domDelta})`,
      `- **CDP Event Listeners (warm-up → final):** ${warmup.cdpListeners} → ${final.cdpListeners} (Δ ${listenerDelta >= 0 ? '+' : ''}${listenerDelta})`,
      `- **Max Active rAF Loops:** ${maxRafLoops}`,
      `- **Max Live AudioNodes:** ${maxAudioNodes}`,
      `- **Leaked \`yt-dlp.exe\` Processes:** ${final.activeYtDlpProcesses} in-app / ${finalOsYtDlp} OS (peak ${maxActiveYtDlp})`,
      `- **OS \`java.exe\` Processes:** ${osJavaProcesses} (zero Java runtime)`,
      '',
      '| Cycle | Elapsed (s) | JS Heap (MB) | DOM Nodes | CDP Listeners | Hook Listeners | rAF Loops | AudioNodes | yt-dlp |',
      '|------:|------------:|-------------:|----------:|--------------:|---------------:|----------:|-----------:|-------:|',
      ...samples.map(
        (s) =>
          `| ${s.cycle} | ${s.elapsedSec.toFixed(1)} | ${s.jsHeapMb.toFixed(2)} | ${s.domNodes} | ${s.cdpListeners} | ${s.activeListeners} | ${s.activeRafLoops} | ${s.liveAudioNodes} | ${s.activeYtDlpProcesses}/${s.osYtDlpProcesses} |`,
      ),
      '',
    ];
    fs.writeFileSync(path.join(docsDir, 'stress-test-results.md'), mdLines.join('\n'), 'utf8');

    console.log(`\n=== Stress Test Summary ===`);
    console.log(`Result:       ${passed ? 'PASS' : 'FAIL'}`);
    console.log(
      `Heap Delta:   ${heapDeltaMb >= 0 ? '+' : ''}${heapDeltaMb.toFixed(2)} MB (${warmup.jsHeapMb} -> ${final.jsHeapMb} MB)`,
    );
    console.log(`DOM Delta:    ${domDelta >= 0 ? '+' : ''}${domDelta}`);
    console.log(`yt-dlp Leaks: ${final.activeYtDlpProcesses} in-app / ${finalOsYtDlp} OS`);
    console.log(`java.exe:     ${osJavaProcesses}`);
    console.log(`Report:       docs/stress-test-results.md\n`);

    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    await electronApp.close().catch(() => {});
    try {
      fs.rmSync(tempPortableDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle lag
    }
  }
}

main().catch((err) => {
  console.error('[stress] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXE = path.join(REPO_ROOT, 'target', 'release', 'spotibai.exe');
const CDP_PORT = 9231;

function parseArgInt(name: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const n = Number.parseInt(hit.slice(name.length + 3), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function samplePrivateWsAndHandles(hostPid: number): {
  totalPrivateMb: number;
  hostPrivateMb: number;
  handles: number;
  ytDlp: number;
  roles: Array<{ role: string; privateWsMb: number; handles: number }>;
} {
  const ps = `
$hostPid = ${hostPid}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine
$byP = @{}
$meta = @{}
foreach ($p in $all) {
  $id = [int]$p.ProcessId
  $pp = [int]$p.ParentProcessId
  $meta[$id] = $p
  if (-not $byP.ContainsKey($pp)) { $byP[$pp] = @() }
  $byP[$pp] += $id
}
$pids = New-Object System.Collections.Generic.HashSet[int]
$q = New-Object System.Collections.Generic.Queue[int]
$q.Enqueue($hostPid)
while ($q.Count -gt 0) {
  $cur = $q.Dequeue()
  if ($pids.Add($cur) -and $byP.ContainsKey($cur)) {
    foreach ($c in $byP[$cur]) { $q.Enqueue($c) }
  }
}
$procs = @{}
foreach ($id in $pids) {
  $gp = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($gp) { $procs[$id] = $gp }
}
$perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $pids.Contains([int]$_.IDProcess) }
$hp = $perf | Where-Object { [int]$_.IDProcess -eq $hostPid } | Select-Object -First 1
$yt = (Get-Process -Name 'yt-dlp' -ErrorAction SilentlyContinue | Measure-Object).Count
$roles = @()
foreach ($row in $perf) {
  $id = [int]$row.IDProcess
  $m = $meta[$id]
  $cmd = if ($m -and $m.CommandLine) { [string]$m.CommandLine } else { '' }
  $role = if ($id -eq $hostPid) { 'rust-host' }
    elseif ($cmd -match '--type=([^\\s]+)') { $Matches[1] }
    else { 'wv2-browser' }
  $h = if ($procs.ContainsKey($id)) { [int]$procs[$id].HandleCount } else { 0 }
  $roles += [PSCustomObject]@{
    role = $role
    privateWsMb = [math]::Round([double]$row.WorkingSetPrivate / 1MB, 2)
    handles = $h
  }
}
[PSCustomObject]@{
  totalPrivateMb = [math]::Round(($perf | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB, 2)
  hostPrivateMb = if ($hp) { [math]::Round([double]$hp.WorkingSetPrivate / 1MB, 2) } else { 0 }
  handles = [int]($procs.Values | Measure-Object HandleCount -Sum).Sum
  ytDlp = [int]$yt
  roles = $roles
} | ConvertTo-Json -Depth 3 -Compress
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  try {
    return JSON.parse((res.stdout || '').trim());
  } catch {
    return { totalPrivateMb: 0, hostPrivateMb: 0, handles: 0, ytDlp: 0, roles: [] };
  }
}

async function waitForCdp(port: number, timeoutMs = 20000): Promise<Browser> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`Timed out waiting for CDP on ${port}`);
}

async function main(): Promise<void> {
  const totalCycles = parseArgInt('cycles', 1000);
  const sampleEvery = parseArgInt('sample-every', 100);
  const exePath = process.argv.find((a) => a.startsWith('--exe='))?.slice(6) ?? DEFAULT_EXE;
  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable missing: ${exePath}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-tauri-stress-'));
  console.log(`\n=== Spotibai Tauri v2 + Rust ${totalCycles}-Cycle Stress Test ===`);

  const child = spawn(exePath, ['--stress-mode'], {
    env: {
      ...process.env,
      SPOTIBAI_STRESS_MODE: '1',
      SPOTIBAI_PORTABLE_DIR: tempDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: 'ignore',
  });

  const hostPid = child.pid!;
  try {
    const browser = await waitForCdp(CDP_PORT);
    let page = browser.contexts().flatMap((c) => c.pages()).find((p) => {
      try {
        const u = p.url();
        return u.startsWith('http://tauri.localhost') && !u.includes('mode=splash') && !u.includes('mode=mini');
      } catch {
        return false;
      }
    });
    for (let retry = 0; !page && retry < 100; retry++) {
      await new Promise((r) => setTimeout(r, 100));
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => {
        try {
          const u = p.url();
          return u.startsWith('http://tauri.localhost') && !u.includes('mode=splash') && !u.includes('mode=mini');
        } catch {
          return false;
        }
      });
    }
    if (!page) throw new Error('Main page did not appear');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2500);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.enable');

    const collect = async (cycle: number) => {
      await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
      const osMetrics = samplePrivateWsAndHandles(hostPid);
      const domCount = await page.evaluate(() => document.querySelectorAll('*').length).catch(() => 0);
      console.log(
        `  [cycle ${String(cycle).padStart(4, ' ')}] totalPrivate=${osMetrics.totalPrivateMb.toFixed(2)} MB | host=${osMetrics.hostPrivateMb.toFixed(2)} MB | handles=${osMetrics.handles} | dom=${domCount} | yt-dlp=${osMetrics.ytDlp}`,
      );
      return { cycle, ...osMetrics, domCount };
    };

    const samples = [await collect(0)];
    const navLabels = ['Home', 'Search', 'Library', 'Settings'];

    const includeMini = !process.argv.includes('--no-mini');
    const explicitMiniToggles = process.argv.find((a) => a.startsWith('--mini-toggles='))
      ? parseArgInt('mini-toggles', 50)
      : 0;
    for (let c = 1; c <= totalCycles; c++) {
      await page.evaluate(
        async ({ label, vol }) => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').trim().includes(label),
          );
          btn?.click();
          const api = window.reZero;
          if (api?.preferences) {
            await api.preferences.set({ crossfadeDurationSec: (vol % 12) + 1 }).catch(() => undefined);
          }
        },
        { label: navLabels[c % navLabels.length]!, vol: c },
      );

      if (includeMini && explicitMiniToggles === 0 && c % 25 === 0) {
        // Exercise mini-player open/close lifecycle with realistic settle window
        await page.evaluate(async () => {
          await window.reZero?.windowControls?.setMiniMode?.(true).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 120));
          await window.reZero?.windowControls?.setMiniMode?.(false).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 60));
        });
      }

      if (c % sampleEvery === 0) {
        samples.push(await collect(c));
      }
    }

    let miniReport: Record<string, unknown> | null = null;
    if (explicitMiniToggles > 0) {
      console.log(`\n--- MiniPlayer ${explicitMiniToggles}x Toggle Stress ---`);
      await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
      let m0 = samplePrivateWsAndHandles(hostPid);
      let m1Warm = m0;
      console.log(
        `  [mini  0] totalPrivate=${m0.totalPrivateMb.toFixed(2)} MB | host=${m0.hostPrivateMb.toFixed(2)} MB | handles=${m0.handles}`,
      );
      for (let m = 1; m <= explicitMiniToggles; m++) {
        await page.evaluate(async () => {
          await window.reZero?.windowControls?.setMiniMode?.(true).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 220));
          await window.reZero?.windowControls?.setMiniMode?.(false).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 140));
        });
        if (m === 1) {
          await new Promise((r) => setTimeout(r, 400));
          await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
          m1Warm = samplePrivateWsAndHandles(hostPid);
          console.log(
            `  [mini  1] totalPrivate=${m1Warm.totalPrivateMb.toFixed(2)} MB | host=${m1Warm.hostPrivateMb.toFixed(2)} MB | handles=${m1Warm.handles}`,
          );
        } else if (m % 10 === 0 || m === explicitMiniToggles) {
          await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
          const cur = samplePrivateWsAndHandles(hostPid);
          console.log(
            `  [mini ${String(m).padStart(2, ' ')}] totalPrivate=${cur.totalPrivateMb.toFixed(2)} MB | host=${cur.hostPrivateMb.toFixed(2)} MB | handles=${cur.handles}`,
          );
        }
      }
      await new Promise((r) => setTimeout(r, 800));
      await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
      const m1 = samplePrivateWsAndHandles(hostPid);
      const miniWsDelta = Math.round((m1.totalPrivateMb - m0.totalPrivateMb) * 100) / 100;
      const miniHandleDelta = m1.handles - m0.handles;
      const steadyDeltaMb = Math.round((m1.totalPrivateMb - m1Warm.totalPrivateMb) * 100) / 100;
      const steadyDeltaHandles = m1.handles - m1Warm.handles;
      miniReport = {
        toggles: explicitMiniToggles,
        beforeMb: m0.totalPrivateMb,
        warmMb: m1Warm.totalPrivateMb,
        afterMb: m1.totalPrivateMb,
        deltaMb: miniWsDelta,
        steadyDeltaMb,
        beforeHandles: m0.handles,
        warmHandles: m1Warm.handles,
        afterHandles: m1.handles,
        deltaHandles: miniHandleDelta,
        steadyDeltaHandles,
      };
      console.log(
        `  MiniPlayer ${explicitMiniToggles}x Delta (0->${explicitMiniToggles}): ${miniWsDelta >= 0 ? '+' : ''}${miniWsDelta.toFixed(2)} MB | handles ${miniHandleDelta >= 0 ? '+' : ''}${miniHandleDelta}`,
      );
      console.log(
        `  MiniPlayer Steady Delta (1->${explicitMiniToggles}): ${steadyDeltaMb >= 0 ? '+' : ''}${steadyDeltaMb.toFixed(2)} MB | handles ${steadyDeltaHandles >= 0 ? '+' : ''}${steadyDeltaHandles}`,
      );
    }

    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const wsDelta = Math.round((last.totalPrivateMb - first.totalPrivateMb) * 100) / 100;
    const hostDelta = Math.round((last.hostPrivateMb - first.hostPrivateMb) * 100) / 100;
    const handleDelta = last.handles - first.handles;

    const sumByRole = (roles: Array<{ role: string; privateWsMb: number; handles: number }>) => {
      const m = new Map<string, { mb: number; handles: number; count: number }>();
      for (const r of roles) {
        const cur = m.get(r.role) ?? { mb: 0, handles: 0, count: 0 };
        cur.mb += r.privateWsMb;
        cur.handles += r.handles;
        cur.count += 1;
        m.set(r.role, cur);
      }
      return m;
    };
    const r0 = sumByRole(first.roles);
    const r1 = sumByRole(last.roles);
    const allRoles = Array.from(new Set([...r0.keys(), ...r1.keys()])).sort();

    console.log('\n=== Stress Test Summary ===');
    console.log(`Total Private WS Delta: ${wsDelta >= 0 ? '+' : ''}${wsDelta.toFixed(2)} MB (target <= 1.00 MB)`);
    console.log(`Rust Host Private Delta:${hostDelta >= 0 ? ' +' : ' '}${hostDelta.toFixed(2)} MB (${first.hostPrivateMb.toFixed(2)} -> ${last.hostPrivateMb.toFixed(2)} MB)`);
    console.log(`Handle Delta:           ${handleDelta >= 0 ? '+' : ''}${handleDelta}`);
    console.log(`DOM Node Delta:         ${last.domCount - first.domCount >= 0 ? '+' : ''}${last.domCount - first.domCount} (${first.domCount} -> ${last.domCount})`);
    console.log(`Leaked yt-dlp.exe:      ${last.ytDlp}`);
    if (miniReport) {
      console.log(`MiniPlayer Stress JSON: ${JSON.stringify(miniReport)}`);
    }
    console.log('\nPer-role breakdown (cycle 0 -> final):');
    for (const role of allRoles) {
      const a = r0.get(role) ?? { mb: 0, handles: 0, count: 0 };
      const b = r1.get(role) ?? { mb: 0, handles: 0, count: 0 };
      const dMb = b.mb - a.mb;
      const dH = b.handles - a.handles;
      console.log(
        `  ${role.padEnd(18)} ${a.mb.toFixed(2).padStart(7)} -> ${b.mb.toFixed(2).padStart(7)} MB (${dMb >= 0 ? '+' : ''}${dMb.toFixed(2)}) | handles ${a.handles} -> ${b.handles} (${dH >= 0 ? '+' : ''}${dH})`,
      );
    }
    await browser.close().catch(() => undefined);

    if (last.ytDlp > 0) {
      throw new Error(`Detected ${last.ytDlp} leaked yt-dlp.exe processes!`);
    }
  } finally {
    spawnSync('taskkill', ['/PID', String(hostPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => setTimeout(r, 250));
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Transient Windows file lock on WebView2 profile immediately after taskkill
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

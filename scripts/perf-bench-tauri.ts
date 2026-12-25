import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_EXE = path.join(REPO_ROOT, 'target', 'release', 'spotibai.exe');
const CDP_PORT = 9229;

function parseArg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3).trim() : fallback;
}

function round(n: number, d = 2): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx]!;
}

interface TreeMetrics {
  hostPid: number;
  hostPrivateMb: number;
  hostWorkingMb: number;
  hostHandles: number;
  webviewCount: number;
  webviewPrivateMb: number;
  totalPrivateMb: number;
  totalWorkingMb: number;
  totalHandles: number;
  totalCpuSec: number;
  gpuPct: number;
  gpuDedicatedMb: number;
  gpuSharedMb: number;
  ytDlpCount: number;
}

function sampleProcessTree(hostPid: number): TreeMetrics {
  const ps = `
$hostPid = ${hostPid}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name
$byParent = @{}
foreach ($p in $all) {
  $pp = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = @() }
  $byParent[$pp] += [int]$p.ProcessId
}
$pids = New-Object System.Collections.Generic.HashSet[int]
$q = New-Object System.Collections.Generic.Queue[int]
$q.Enqueue($hostPid)
while ($q.Count -gt 0) {
  $cur = $q.Dequeue()
  if ($pids.Add($cur) -and $byParent.ContainsKey($cur)) {
    foreach ($c in $byParent[$cur]) { $q.Enqueue($c) }
  }
}
$procs = foreach ($id in $pids) { Get-Process -Id $id -ErrorAction SilentlyContinue }
$hostProc = $procs | Where-Object { $_.Id -eq $hostPid } | Select-Object -First 1
$wvProcs = $procs | Where-Object { $_.Id -ne $hostPid -and $_.ProcessName -match 'msedgewebview2' }
$hostPriv = if ($hostProc) { $hostProc.PrivateMemorySize64 / 1MB } else { 0 }
$hostWs = if ($hostProc) { $hostProc.WorkingSet64 / 1MB } else { 0 }
$hostH = if ($hostProc) { $hostProc.HandleCount } else { 0 }
$wvPriv = ($wvProcs | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB
$totPriv = ($procs | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB
$totWs = ($procs | Measure-Object WorkingSet64 -Sum).Sum / 1MB
$totH = ($procs | Measure-Object HandleCount -Sum).Sum
$totCpu = ($procs | Measure-Object CPU -Sum).Sum
$yt = (Get-Process -Name 'yt-dlp' -ErrorAction SilentlyContinue | Measure-Object).Count
$gpu = 0.0
$gpuDed = 0.0
$gpuShr = 0.0
try {
  $samples = (Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -ErrorAction Stop).CounterSamples
  foreach ($s in $samples) {
    foreach ($id in $pids) {
      if ($s.InstanceName -match "pid_\${id}_") { $gpu += $s.CookedValue }
    }
  }
} catch {}
try {
  $memSamples = (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Process Memory(*)\\Shared Usage' -ErrorAction Stop).CounterSamples
  foreach ($s in $memSamples) {
    foreach ($id in $pids) {
      if ($s.InstanceName -match "pid_\${id}_") {
        if ($s.Path -match 'dedicated usage') { $gpuDed += $s.CookedValue / 1MB }
        elseif ($s.Path -match 'shared usage') { $gpuShr += $s.CookedValue / 1MB }
      }
    }
  }
} catch {}
[PSCustomObject]@{
  hostPid = $hostPid
  hostPrivateMb = [math]::Round($hostPriv, 2)
  hostWorkingMb = [math]::Round($hostWs, 2)
  hostHandles = [int]$hostH
  webviewCount = @($wvProcs).Count
  webviewPrivateMb = [math]::Round($wvPriv, 2)
  totalPrivateMb = [math]::Round($totPriv, 2)
  totalWorkingMb = [math]::Round($totWs, 2)
  totalHandles = [int]$totH
  totalCpuSec = [math]::Round($totCpu, 4)
  gpuPct = [math]::Round($gpu, 2)
  gpuDedicatedMb = [math]::Round($gpuDed, 2)
  gpuSharedMb = [math]::Round($gpuShr, 2)
  ytDlpCount = [int]$yt
} | ConvertTo-Json -Compress
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  try {
    return JSON.parse((res.stdout || '').trim()) as TreeMetrics;
  } catch {
    return {
      hostPid,
      hostPrivateMb: 0,
      hostWorkingMb: 0,
      hostHandles: 0,
      webviewCount: 0,
      webviewPrivateMb: 0,
      totalPrivateMb: 0,
      totalWorkingMb: 0,
      totalHandles: 0,
      totalCpuSec: 0,
      gpuPct: 0,
      gpuDedicatedMb: 0,
      gpuSharedMb: 0,
      ytDlpCount: 0,
    };
  }
}

async function waitForCdp(port: number, timeoutMs = 20000): Promise<Browser> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  throw new Error(`Timed out waiting for WebView2 CDP on port ${port}`);
}

async function waitForMainPage(browser: Browser, timeoutMs = 15000): Promise<Page> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const hit = pages.find((p) => {
      try {
        const u = p.url();
        return u.startsWith('http://tauri.localhost') && !u.includes('mode=splash') && !u.includes('mode=mini');
      } catch {
        return false;
      }
    });
    if (hit && !hit.isClosed()) {
      await hit.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => undefined);
      await hit
        .waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, {
          timeout: 8000,
        })
        .catch(() => undefined);
      return hit;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('Timed out waiting for main http://tauri.localhost page');
}

async function launchSpotibai(
  exePath: string,
  portableDir: string,
  enableSuspend: boolean,
): Promise<{ child: ChildProcess; launchToReadyMs: number; engineBootMs: number }> {
  const t0 = performance.now();
  const child = spawn(exePath, [], {
    env: {
      ...process.env,
      SPOTIBAI_PORTABLE_DIR: portableDir,
      SPOTIBAI_ENABLE_SUSPEND: enableSuspend ? '1' : '0',
      SPOTIBAI_DISABLE_SUSPEND: enableSuspend ? '0' : '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: 'ignore',
    windowsHide: false,
  });

  const browser = await waitForCdp(CDP_PORT, 20000);
  const mainPage = await waitForMainPage(browser, 15000);
  const launchToReadyMs = round(performance.now() - t0, 1);
  const status = await mainPage
    .evaluate(async () => await window.reZero?.backend?.getStatus?.())
    .catch(() => null);
  const engineBootMs = typeof status?.startupMs === 'number' ? status.startupMs : 0;
  await browser.close().catch(() => undefined);
  return { child, launchToReadyMs, engineBootMs };
}

function killProcessTree(pid?: number): void {
  if (!pid) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

async function main(): Promise<void> {
  const exePath = parseArg('exe', DEFAULT_EXE);
  const label = parseArg('label', 'phase1-baseline');
  const outPath = parseArg('out', '');
  const enableSuspend = parseArg('suspend', '0') === '1';
  const startupRuns = Number.parseInt(parseArg('startup-runs', '5'), 10) || 5;
  const idleSec = Number.parseInt(parseArg('idle-sec', '15'), 10) || 15;
  const cdpAudit = parseArg('cdp-audit', '0') === '1';

  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-tauri-bench-'));
  const fileSizeMb = round(fs.statSync(exePath).size / (1024 * 1024), 2);
  console.log(`\n=== Spotibai Tauri v2 + Rust Benchmark (${label}) ===`);
  console.log(`Binary: ${exePath} (${fileSizeMb} MB) | Suspend: ${enableSuspend}\n`);

  // Warmup first-run WebView2 data directory creation once so cold startup reflects real repeat launches
  {
    const w = await launchSpotibai(exePath, tempDir, enableSuspend);
    killProcessTree(w.child.pid);
    await new Promise((r) => setTimeout(r, 700));
  }

  const startupSamples: number[] = [];
  const engineSamples: number[] = [];
  for (let i = 0; i < startupRuns; i++) {
    const { child, launchToReadyMs, engineBootMs } = await launchSpotibai(
      exePath,
      tempDir,
      enableSuspend,
    );
    startupSamples.push(launchToReadyMs);
    engineSamples.push(engineBootMs);
    console.log(`  Startup #${i + 1}: ${launchToReadyMs} ms (engine: ${engineBootMs} ms)`);
    killProcessTree(child.pid);
    await new Promise((r) => setTimeout(r, 700));
  }

  // Sustained session for Idle Visible RAM / CPU / GPU / VRAM + IPC latencies
  const { child } = await launchSpotibai(exePath, tempDir, enableSuspend);
  const hostPid = child.pid!;
  try {
    await new Promise((r) => setTimeout(r, 3000));

    // Measure IPC round-trip latencies (prefs_get + seek/skip invoke path)
    let ipcMetrics: Record<string, unknown> = {};
    let cdpAuditResult: Record<string, unknown> = {};
    {
      const browser = await waitForCdp(CDP_PORT, 15000);
      const mainPage = await waitForMainPage(browser);
      ipcMetrics = await mainPage.evaluate(async () => {
        const samplesPrefs: number[] = [];
        const samplesStatus: number[] = [];
        for (let i = 0; i < 15; i++) {
          const t0 = performance.now();
          await window.reZero?.preferences?.get();
          samplesPrefs.push(performance.now() - t0);
          const t1 = performance.now();
          await window.reZero?.backend?.getStatus();
          samplesStatus.push(performance.now() - t1);
        }
        samplesPrefs.sort((a, b) => a - b);
        samplesStatus.sort((a, b) => a - b);
        return {
          prefsGetP50Ms: Math.round((samplesPrefs[Math.floor(samplesPrefs.length / 2)] ?? 0) * 100) / 100,
          backendStatusP50Ms: Math.round((samplesStatus[Math.floor(samplesStatus.length / 2)] ?? 0) * 100) / 100,
        };
      });

      if (cdpAudit) {
        const cdp = await mainPage.context().newCDPSession(mainPage);
        await cdp.send('Performance.enable');
        const m0 = (await cdp.send('Performance.getMetrics')).metrics;
        const map0 = Object.fromEntries(m0.map((x) => [x.name, x.value]));
        const rafCount = await mainPage.evaluate<number>(
          `new Promise(resolve => { let count = 0; let alive = true; const tick = () => { count++; if (alive) requestAnimationFrame(tick); }; requestAnimationFrame(tick); setTimeout(() => { alive = false; resolve(count); }, 1000); })`,
        );
        const m1 = (await cdp.send('Performance.getMetrics')).metrics;
        const map1 = Object.fromEntries(m1.map((x) => [x.name, x.value]));
        cdpAuditResult = {
          rafPerSecIdle: rafCount,
          layoutCountDelta: (map1.LayoutCount ?? 0) - (map0.LayoutCount ?? 0),
          recalcStyleDelta: (map1.RecalcStyleCount ?? 0) - (map0.RecalcStyleCount ?? 0),
          jsHeapUsedMb: round((map1.JSHeapUsedSize ?? 0) / (1024 * 1024), 2),
          pagesOpenAfterSplash: browser.contexts().flatMap((c) => c.pages()).length,
        };
      }
      await browser.close().catch(() => undefined);
    }

    // Idle visible sampling
    const cores = Math.max(1, os.cpus().length);
    const vis0 = sampleProcessTree(hostPid);
    const visStart = Date.now();
    await new Promise((r) => setTimeout(r, idleSec * 1000));
    const vis1 = sampleProcessTree(hostPid);
    const visElapsed = (Date.now() - visStart) / 1000;
    const visCpuAvg = round(((vis1.totalCpuSec - vis0.totalCpuSec) / (visElapsed * cores)) * 100, 2);

    // Hidden / TrySuspend sampling
    let hiddenMetrics: Record<string, unknown> = {};
    if (enableSuspend) {
      const browser = await waitForCdp(CDP_PORT, 10000).catch(() => null);
      const mainPage = browser ? await waitForMainPage(browser).catch(() => null) : null;
      if (mainPage) {
        await mainPage
          .evaluate(() => {
            void window.reZero?.windowControls?.close?.();
          })
          .catch(() => undefined);
      }
      await browser?.close().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 4500)); // Past 2.5 s TrySuspend debounce
      const hid0 = sampleProcessTree(hostPid);
      const hidStart = Date.now();
      await new Promise((r) => setTimeout(r, 10_000));
      const hid1 = sampleProcessTree(hostPid);
      const hidElapsed = (Date.now() - hidStart) / 1000;
      const hidCpuAvg = round(((hid1.totalCpuSec - hid0.totalCpuSec) / (hidElapsed * cores)) * 100, 2);
      hiddenMetrics = {
        cpuAvgPct: Math.max(0, hidCpuAvg),
        hostPrivateMb: hid1.hostPrivateMb,
        webviewCount: hid1.webviewCount,
        webviewPrivateMb: hid1.webviewPrivateMb,
        totalPrivateMb: hid1.totalPrivateMb,
        totalWorkingMb: hid1.totalWorkingMb,
        gpuPct: hid1.gpuPct,
        gpuDedicatedMb: hid1.gpuDedicatedMb,
        gpuSharedMb: hid1.gpuSharedMb,
        handles: hid1.totalHandles,
        ytDlpCount: hid1.ytDlpCount,
      };
    }

    const report = {
      label,
      timestamp: new Date().toISOString(),
      exePath,
      exeSizeMb: fileSizeMb,
      enableSuspend,
      startupMs: {
        samples: startupSamples,
        p50: percentile(startupSamples, 50),
        p95: percentile(startupSamples, 95),
        max: Math.max(...startupSamples),
        engineP50: percentile(engineSamples, 50),
      },
      ipcMetrics,
      cdpAudit: cdpAuditResult,
      idleVisible: {
        durationSec: idleSec,
        cpuAvgPct: Math.max(0, visCpuAvg),
        hostPrivateMb: vis1.hostPrivateMb,
        webviewCount: vis1.webviewCount,
        webviewPrivateMb: vis1.webviewPrivateMb,
        totalPrivateMb: vis1.totalPrivateMb,
        totalWorkingMb: vis1.totalWorkingMb,
        gpuPct: vis1.gpuPct,
        gpuDedicatedMb: vis1.gpuDedicatedMb,
        gpuSharedMb: vis1.gpuSharedMb,
        handles: vis1.totalHandles,
        ytDlpCount: vis1.ytDlpCount,
      },
      idleHiddenSuspended: hiddenMetrics,
    };

    console.log('\n--- Results ---');
    console.log(JSON.stringify(report, null, 2));
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    }
  } finally {
    killProcessTree(hostPid);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

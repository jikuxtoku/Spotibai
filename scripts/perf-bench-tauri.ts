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

interface RoleRow {
  pid: number;
  role: string;
  privateWsMb: number;
  commitMb: number;
  workingSetMb: number;
}

interface TreeMetrics {
  hostPid: number;
  hostPrivateWsMb: number;
  hostCommitMb: number;
  hostHandles: number;
  webviewCount: number;
  webviewPrivateWsMb: number;
  totalPrivateWsMb: number;
  totalCommitMb: number;
  totalWorkingMb: number;
  totalHandles: number;
  totalCpuSec: number;
  gpuPct: number;
  gpuDedicatedMb: number;
  gpuSharedMb: number;
  ytDlpCount: number;
  roles: RoleRow[];
}

function sampleProcessTree(hostPid: number): TreeMetrics {
  const ps = `
$hostPid = ${hostPid}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine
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
$perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $pids.Contains([int]$_.IDProcess) }
$roles = @()
$hostPriv = 0.0; $hostCom = 0.0; $hostH = 0; $wvPriv = 0.0; $wvCount = 0
$totPriv = 0.0; $totCom = 0.0; $totWs = 0.0; $totH = 0; $totCpu = 0.0
foreach ($gp in $procs) {
  $id = [int]$gp.Id
  $pf = $perf | Where-Object { [int]$_.IDProcess -eq $id } | Select-Object -First 1
  $cl = ($all | Where-Object { [int]$_.ProcessId -eq $id } | Select-Object -First 1).CommandLine
  $role = if ($id -eq $hostPid) { 'rust-host' } elseif ($cl -match '--type=([^\\s]+)') { $Matches[1] } else { 'wv2-browser' }
  $pws = if ($pf) { [double]$pf.WorkingSetPrivate / 1MB } else { 0.0 }
  $com = [double]$gp.PrivateMemorySize64 / 1MB
  $ws = [double]$gp.WorkingSet64 / 1MB
  $totPriv += $pws; $totCom += $com; $totWs += $ws; $totH += [int]$gp.HandleCount; $totCpu += [double]$gp.CPU
  if ($id -eq $hostPid) { $hostPriv = $pws; $hostCom = $com; $hostH = [int]$gp.HandleCount }
  else { $wvPriv += $pws; $wvCount++ }
  $roles += [PSCustomObject]@{ pid=$id; role=$role; privateWsMb=[math]::Round($pws,2); commitMb=[math]::Round($com,2); workingSetMb=[math]::Round($ws,2) }
}
$yt = (Get-Process -Name 'yt-dlp' -ErrorAction SilentlyContinue | Measure-Object).Count
$gpu = 0.0; $gpuDed = 0.0; $gpuShr = 0.0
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
  hostPrivateWsMb = [math]::Round($hostPriv, 2)
  hostCommitMb = [math]::Round($hostCom, 2)
  hostHandles = [int]$hostH
  webviewCount = [int]$wvCount
  webviewPrivateWsMb = [math]::Round($wvPriv, 2)
  totalPrivateWsMb = [math]::Round($totPriv, 2)
  totalCommitMb = [math]::Round($totCom, 2)
  totalWorkingMb = [math]::Round($totWs, 2)
  totalHandles = [int]$totH
  totalCpuSec = [math]::Round($totCpu, 4)
  gpuPct = [math]::Round($gpu, 2)
  gpuDedicatedMb = [math]::Round($gpuDed, 2)
  gpuSharedMb = [math]::Round($gpuShr, 2)
  ytDlpCount = [int]$yt
  roles = $roles
} | ConvertTo-Json -Depth 4 -Compress
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 25000,
  });
  try {
    return JSON.parse((res.stdout || '').trim()) as TreeMetrics;
  } catch {
    return {
      hostPid,
      hostPrivateWsMb: 0,
      hostCommitMb: 0,
      hostHandles: 0,
      webviewCount: 0,
      webviewPrivateWsMb: 0,
      totalPrivateWsMb: 0,
      totalCommitMb: 0,
      totalWorkingMb: 0,
      totalHandles: 0,
      totalCpuSec: 0,
      gpuPct: 0,
      gpuDedicatedMb: 0,
      gpuSharedMb: 0,
      ytDlpCount: 0,
      roles: [],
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
  withCdp: boolean,
): Promise<{ child: ChildProcess; launchToReadyMs: number; engineBootMs: number }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SPOTIBAI_PORTABLE_DIR: portableDir,
    SPOTIBAI_ENABLE_SUSPEND: enableSuspend ? '1' : '0',
    SPOTIBAI_DISABLE_SUSPEND: enableSuspend ? '0' : '1',
  };
  if (withCdp) {
    env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${CDP_PORT}`;
  }
  const t0 = performance.now();
  const child = spawn(exePath, [], { env, stdio: 'ignore', windowsHide: false });
  if (!withCdp) {
    return { child, launchToReadyMs: 0, engineBootMs: 0 };
  }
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
  const label = parseArg('label', 'phase2');
  const outPath = parseArg('out', '');
  const enableSuspend = parseArg('suspend', '1') === '1';
  const startupRuns = Number.parseInt(parseArg('startup-runs', '5'), 10) || 5;
  const idleSec = Number.parseInt(parseArg('idle-sec', '15'), 10) || 15;
  const cdpAudit = parseArg('cdp-audit', '1') === '1';

  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-tauri-bench-'));
  const fileSizeMb = round(fs.statSync(exePath).size / (1024 * 1024), 2);
  console.log(`\n=== Spotibai Tauri v2 + Rust Benchmark (${label}) ===`);
  console.log(`Binary: ${exePath} (${fileSizeMb} MB) | Suspend: ${enableSuspend}\n`);

  // Warmup first-run WebView2 data dir once
  {
    const w = await launchSpotibai(exePath, tempDir, enableSuspend, true);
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
      true,
    );
    startupSamples.push(launchToReadyMs);
    engineSamples.push(engineBootMs);
    console.log(`  Startup #${i + 1}: ${launchToReadyMs} ms (engine: ${engineBootMs} ms)`);
    killProcessTree(child.pid);
    await new Promise((r) => setTimeout(r, 700));
  }

  // 1. CDP metrics + IPC latency + Layer/Paint audit
  let ipcMetrics: Record<string, unknown> = {};
  let cdpAuditResult: Record<string, unknown> = {};
  {
    const { child } = await launchSpotibai(exePath, tempDir, enableSuspend, true);
    try {
      await new Promise((r) => setTimeout(r, 2500));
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
    } finally {
      killProcessTree(child.pid);
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  // 2. TRUE Non-CDP Visible Idle RAM / CPU / GPU / VRAM (matches real end-user Task Manager!)
  const cores = Math.max(1, os.cpus().length);
  const { child: nonCdpChild } = await launchSpotibai(exePath, tempDir, false, false);
  const nonCdpPid = nonCdpChild.pid!;
  let idleVisible: Record<string, unknown> = {};
  try {
    await new Promise((r) => setTimeout(r, 4000));
    const vis0 = sampleProcessTree(nonCdpPid);
    const visStart = Date.now();
    await new Promise((r) => setTimeout(r, idleSec * 1000));
    const vis1 = sampleProcessTree(nonCdpPid);
    const visElapsed = (Date.now() - visStart) / 1000;
    const visCpuAvg = round(((vis1.totalCpuSec - vis0.totalCpuSec) / (visElapsed * cores)) * 100, 2);
    idleVisible = {
      durationSec: idleSec,
      cpuAvgPct: Math.max(0, visCpuAvg),
      hostPrivateWsMb: vis1.hostPrivateWsMb,
      webviewCount: vis1.webviewCount,
      webviewPrivateWsMb: vis1.webviewPrivateWsMb,
      totalPrivateWsMb: vis1.totalPrivateWsMb,
      totalCommitMb: vis1.totalCommitMb,
      totalWorkingMb: vis1.totalWorkingMb,
      gpuPct: vis1.gpuPct,
      gpuDedicatedMb: vis1.gpuDedicatedMb,
      gpuSharedMb: vis1.gpuSharedMb,
      handles: vis1.totalHandles,
      ytDlpCount: vis1.ytDlpCount,
      roles: vis1.roles,
    };
  } finally {
    killProcessTree(nonCdpPid);
    await new Promise((r) => setTimeout(r, 800));
  }

  // 3. TRUE Non-CDP Hidden / TrySuspend RAM / CPU / GPU / VRAM (uses SPOTIBAI_AUTO_HIDE_MS)
  let hiddenMetrics: Record<string, unknown> = {};
  if (enableSuspend) {
    const suspEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SPOTIBAI_PORTABLE_DIR: tempDir,
      SPOTIBAI_ENABLE_SUSPEND: '1',
      SPOTIBAI_DISABLE_SUSPEND: '0',
      SPOTIBAI_AUTO_HIDE_MS: '1800',
    };
    const suspChild = spawn(exePath, [], { env: suspEnv, stdio: 'ignore', windowsHide: false });
    const suspPid = suspChild.pid!;
    try {
      await new Promise((r) => setTimeout(r, 6500)); // 1.8s auto-hide + 2.5s TrySuspend debounce + trim settle
      const hid0 = sampleProcessTree(suspPid);
      const hidStart = Date.now();
      await new Promise((r) => setTimeout(r, 10_000));
      const hid1 = sampleProcessTree(suspPid);
      const hidElapsed = (Date.now() - hidStart) / 1000;
      const hidCpuAvg = round(((hid1.totalCpuSec - hid0.totalCpuSec) / (hidElapsed * cores)) * 100, 2);
      hiddenMetrics = {
        cpuAvgPct: Math.max(0, hidCpuAvg),
        hostPrivateWsMb: hid1.hostPrivateWsMb,
        webviewCount: hid1.webviewCount,
        webviewPrivateWsMb: hid1.webviewPrivateWsMb,
        totalPrivateWsMb: hid1.totalPrivateWsMb,
        totalCommitMb: hid1.totalCommitMb,
        totalWorkingMb: hid1.totalWorkingMb,
        gpuPct: hid1.gpuPct,
        gpuDedicatedMb: hid1.gpuDedicatedMb,
        gpuSharedMb: hid1.gpuSharedMb,
        handles: hid1.totalHandles,
        ytDlpCount: hid1.ytDlpCount,
        roles: hid1.roles,
      };
    } finally {
      killProcessTree(suspPid);
    }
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
    idleVisible,
    idleHiddenSuspended: hiddenMetrics,
  };

  console.log('\n--- Results ---');
  console.log(JSON.stringify(report, null, 2));
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

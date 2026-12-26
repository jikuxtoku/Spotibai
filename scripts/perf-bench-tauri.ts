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
  handles: number;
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
  $role = if ($id -eq $hostPid) { 'rust-host' } elseif ($cl -match '--type=([^\\s]+)') {
    $t = $Matches[1]
    if ($t -eq 'utility' -and $cl -match '--utility-sub-type=([^\\s]+)') { "utility:$($Matches[1])" } else { $t }
  } else { 'wv2-browser' }
  $pws = if ($pf) { [double]$pf.WorkingSetPrivate / 1MB } else { 0.0 }
  $com = [double]$gp.PrivateMemorySize64 / 1MB
  $ws = [double]$gp.WorkingSet64 / 1MB
  $totPriv += $pws; $totCom += $com; $totWs += $ws; $totH += [int]$gp.HandleCount; $totCpu += [double]$gp.CPU
  if ($id -eq $hostPid) { $hostPriv = $pws; $hostCom = $com; $hostH = [int]$gp.HandleCount }
  else { $wvPriv += $pws; $wvCount++ }
  $roles += [PSCustomObject]@{ pid=$id; role=$role; privateWsMb=[math]::Round($pws,2); commitMb=[math]::Round($com,2); workingSetMb=[math]::Round($ws,2); handles=[int]$gp.HandleCount }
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

function generateBenchWav(filePath: string, durationSec = 90, sampleRate = 48000): void {
  const numChannels = 2;
  const bitsPerSample = 16;
  const numSamples = durationSec * sampleRate;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = numSamples * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // Very quiet 220 Hz tone so playback exercises full 48 kHz WASAPI + DSP path
  for (let i = 0; i < numSamples; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 400);
    const off = 44 + i * 4;
    buf.writeInt16LE(s, off);
    buf.writeInt16LE(s, off + 2);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function setWindowState(hostPid: number, action: 'minimize' | 'hide' | 'restore'): void {
  const cmd = action === 'minimize' ? 6 : action === 'hide' ? 0 : 9;
  const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinCtrl {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$p = Get-Process -Id ${hostPid} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {
  [WinCtrl]::ShowWindow($p.MainWindowHandle, ${cmd}) | Out-Null
}
`;
  spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true });
}

function spawnCoverWindow(durationMs: number): ChildProcess {
  const scriptPath = path.join(os.tmpdir(), `spotibai-cover-${Date.now()}.ps1`);
  const ps = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$f = New-Object System.Windows.Forms.Form
$f.Text = 'BenchCover'
$f.FormBorderStyle = 'None'
$f.WindowState = 'Maximized'
$f.TopMost = $true
$f.BackColor = [System.Drawing.Color]::FromArgb(20, 20, 24)
$t = New-Object System.Windows.Forms.Timer
$t.Interval = ${Math.max(1000, durationMs)}
$t.Add_Tick({ $t.Stop(); $f.Close() })
$f.Add_Shown({ $f.Activate(); $t.Start() })
[void]$f.ShowDialog()
`;
  fs.writeFileSync(scriptPath, ps, 'utf8');
  return spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    stdio: 'ignore',
    windowsHide: false,
  });
}

async function inspectCdpDomAndLayers(page: Page): Promise<Record<string, unknown>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const perfMetrics = (await cdp.send('Performance.getMetrics')).metrics;
  const perfMap = Object.fromEntries(perfMetrics.map((x) => [x.name, x.value]));

  const imgStats = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll('img'));
    const seen = new Set<string>();
    let totalDecodedBytes = 0;
    let over500Count = 0;
    let dataUrlCount = 0;
    let dataUrlChars = 0;
    let loadedCount = 0;
    let maxResCount = 0;
    for (const img of imgs) {
      const src = img.currentSrc || img.src || '';
      if (src.startsWith('data:')) {
        dataUrlCount++;
        dataUrlChars += src.length;
      }
      if (src.includes('maxresdefault')) maxResCount++;
      if (img.complete && img.naturalWidth > 0) {
        loadedCount++;
        if (!seen.has(src)) {
          seen.add(src);
          totalDecodedBytes += img.naturalWidth * img.naturalHeight * 4;
          if (img.naturalWidth > 500 || img.naturalHeight > 500) over500Count++;
        }
      }
    }
    return {
      domImgElements: imgs.length,
      loadedImgElements: loadedCount,
      uniqueLoadedUrls: seen.size,
      decodedRgbaMb: Math.round((totalDecodedBytes / (1024 * 1024)) * 100) / 100,
      over500PxUnique: over500Count,
      maxResDefaultCount: maxResCount,
      dataUrlCount,
      dataUrlKb: Math.round((dataUrlChars / 1024) * 10) / 10,
      domNodeCount: document.querySelectorAll('*').length,
    };
  });

  // Collect LayerTree compositing reasons
  const reasonCounts: Record<string, number> = {};
  let layerCount = 0;
  try {
    await cdp.send('DOM.enable');
    await cdp.send('LayerTree.enable');
    const layerPromise = new Promise<Array<{ layerId: string; width: number; height: number }>>((resolve) => {
      const timer = setTimeout(() => resolve([]), 1500);
      cdp.once('LayerTree.layerTreeDidChange', (ev: { layers?: Array<{ layerId: string; width: number; height: number }> }) => {
        clearTimeout(timer);
        resolve(ev.layers ?? []);
      });
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const prev = document.documentElement.style.opacity;
          document.documentElement.style.opacity = '0.999';
          requestAnimationFrame(() => {
            document.documentElement.style.opacity = prev;
            requestAnimationFrame(() => resolve());
          });
        }),
    );
    const layers = await layerPromise;
    layerCount = layers.length;
    for (const l of layers.slice(0, 60)) {
      if (l.width <= 0 || l.height <= 0) continue;
      try {
        const res = await cdp.send('LayerTree.compositingReasons', { layerId: l.layerId });
        for (const r of res.compositingReasons ?? []) {
          reasonCounts[r] = (reasonCounts[r] ?? 0) + 1;
        }
      } catch {
        // Layer may have vanished mid-inspection
      }
    }
  } catch {
    // LayerTree optional
  } finally {
    await cdp.detach().catch(() => undefined);
  }

  return {
    jsHeapUsedMb: round((perfMap.JSHeapUsedSize ?? 0) / (1024 * 1024), 2),
    jsHeapTotalMb: round((perfMap.JSHeapTotalSize ?? 0) / (1024 * 1024), 2),
    perfNodes: Math.round(perfMap.Nodes ?? 0),
    layerCount,
    compositingReasons: reasonCounts,
    images: imgStats,
  };
}

function summarizeTree(m: TreeMetrics): Record<string, unknown> {
  return {
    hostPrivateWsMb: m.hostPrivateWsMb,
    hostCommitMb: m.hostCommitMb,
    hostHandles: m.hostHandles,
    webviewCount: m.webviewCount,
    webviewPrivateWsMb: m.webviewPrivateWsMb,
    totalPrivateWsMb: m.totalPrivateWsMb,
    totalWorkingMb: m.totalWorkingMb,
    totalCommitMb: m.totalCommitMb,
    totalHandles: m.totalHandles,
    gpuPct: m.gpuPct,
    gpuDedicatedMb: m.gpuDedicatedMb,
    gpuSharedMb: m.gpuSharedMb,
    ytDlpCount: m.ytDlpCount,
    roles: m.roles,
  };
}

function printScenarioLine(name: string, m: TreeMetrics): void {
  console.log(
    `  [${name.padEnd(24)}] PrivateWS=${m.totalPrivateWsMb.toFixed(2).padStart(6)} MB | TotalWS=${m.totalWorkingMb.toFixed(2).padStart(6)} MB | Commit=${m.totalCommitMb.toFixed(2).padStart(6)} MB | Host=${m.hostPrivateWsMb.toFixed(2).padStart(5)} MB | DedVRAM=${m.gpuDedicatedMb.toFixed(1).padStart(5)} MB | Handles=${m.totalHandles}`,
  );
}

async function runRealWorldScenarios(
  exePath: string,
  label: string,
  outPath: string,
  enableSuspend: boolean,
  occludeSec: number,
  minimizeSec: number,
): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-rw-bench-'));
  const fileSizeMb = round(fs.statSync(exePath).size / (1024 * 1024), 2);
  const wavPath = path.join(tempDir, 'music', 'bench-track.wav');
  generateBenchWav(wavPath, 150, 48000);
  console.log(`\n=== Spotibai 4-Scenario Real-World RAM Forensics (${label}) ===`);
  console.log(`Binary: ${exePath} (${fileSizeMb} MB) | Temp: ${tempDir}\n`);

  const cores = Math.max(1, os.cpus().length);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SPOTIBAI_PORTABLE_DIR: tempDir,
    SPOTIBAI_ENABLE_SUSPEND: enableSuspend ? '1' : '0',
    SPOTIBAI_DISABLE_SUSPEND: enableSuspend ? '0' : '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
  };

  // Warm once so WebView2 profile exists cleanly, then test cold-ish launch in Scenario 1
  const t0 = performance.now();
  const child = spawn(exePath, [], { env, stdio: 'ignore', windowsHide: false });
  const hostPid = child.pid!;
  let coverProc: ChildProcess | null = null;
  let browser: Browser | null = null;

  try {
    browser = await waitForCdp(CDP_PORT, 25000);
    const mainPage = await waitForMainPage(browser, 20000);
    const launchToReadyMs = round(performance.now() - t0, 1);

    // Scenario 1: Cold Launch -> Main Ready (immediately after splash closes)
    await mainPage.waitForTimeout(1200);
    const s1Tree = sampleProcessTree(hostPid);
    const s1Cdp = await inspectCdpDomAndLayers(mainPage);
    printScenarioLine('S1 Cold Launch Ready', s1Tree);

    // Scenario 2: Active Browsing + Playback (15-20 queued, 48 kHz WAV playing, Home->Search->Artist->Library + 80+ remote thumbnails)
    const fallbackIds = [
      'jfKfPfyJRdk', '5qap5aO4i9A', 'DWcJFNfaw9c', 'lTRiuFIWV54', 'rUxyKA_-grg',
      '4xDzrJKXOOY', '7NOSDKb0HlU', 'n61ULEU7CO0', '21qNxnCS8WU', 'MVPTGNGiI-4',
      'f02mOEt11OQ', 'TURbeWK2wwg', 'kgx4WGK0oNU', 'wAPCSnAhhC8', 'Na0w3Mz46GA',
      'S_MOd40zlYU', 'bebuiaSKtU4', 'bP9gMpl1gyQ', '1oYVrxHSGHc', '8Z1eMy2FoX4',
      'yLOM8R6lbQU', 'CLeZyIID9Bo', '8iU8LPEa4o0', 'qH3fETPsqXU', 'l7TxwBhtTUY',
      '0r6C3z3TEKw', '1-xGerv5FOk', 'ALZHF5UqnU4', 'kJQP7kiw5Fk', '9bZkp7q19f0',
      'dQw4w9WgXcQ', 'fJ9rUzIMcZQ', 'RgKAFK5djSk', 'OPf0YbXqDm0', 'JGwWNGJdvx8',
      'hT_nvWreIhg', '60ItHLz5WEA', 'pRpeEdMmmQ0', 'CevxZvSJLk8', '09R8_2nJtjg',
      'YQHsXMglC9A', 'k2qgadSvNyU', 'SlPhMPnQ58k', '3AtDnEC4zak', 'lp-EO5I60KA',
      'uelHwf8o7_U', 'e-ORhEE9VVg', 'fRh_vgS2dFE', 'LsoLEjrDogU', 'kffacxfA7G4',
      'RBumgq5yVrA', 'YqeW9_5kURI', 'pt8VYOfr8To', '2Vv-BfVoq4g', 'bo_efYhYU2A',
      'Q0oIoR9mLwc', 'IcrbM1l_BoI', 'JRfuAukYTKg', 'hLQl3WQQoQ0', 'nfWlot6h_JM',
      'papuvlVeZg8', '7PCkvCPvDXk', 'u9Dg-g7t2l4', 'M11SvDtPBhA', '3tmd-ClpJxA',
      'VbfpW0pbvaU', '6Dh-RL__uN4', 'X2WH8mHJnhM', 'iik25wqIuFo', 'oHg5SJYRHA0',
      'tAGnKpE4NCI', '1w7OgIMMRc4', 'fLexgOxsZu0', 'ktvTqknDobU', 'mWRsgZuwf_8',
      'hTWKbfoikeg', 'zABLecsR5UE', 'Zi_XLOBDo_Y', 'sOnqjkJTMaA', 'FTQbiNvZqaY',
      'DyDfgMOUjCI', 'UceaB4D0jpo', '4NRXx6U8ABQ', 'XXYlFuWEuKI', 'TUVcZfQe-Kw',
    ];

    const seedRes = await mainPage.evaluate(
      async ({ ids, localWav }) => {
        const invoke = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
        const collected: Array<Record<string, unknown>> = [];
        const seen = new Set<string>();
        const api = window.reZero;
        if (api?.audioSource?.search) {
          for (const q of ['lofi chill beats', 'synthwave', 'anime ost', 'acoustic indie']) {
            try {
              const r = await api.audioSource.search(q, 'youtube', 25);
              for (const t of r?.tracks ?? []) {
                if (t?.identifier && !seen.has(t.identifier)) {
                  seen.add(t.identifier);
                  collected.push(t as unknown as Record<string, unknown>);
                }
              }
            } catch {
              // offline fallback below
            }
            if (collected.length >= 85) break;
          }
        }
        // Pad up to 85 tracks with deterministic public YouTube thumbnails if offline or short
        for (const id of ids) {
          if (collected.length >= 85) break;
          const ident = `yt:${id}`;
          if (seen.has(ident)) continue;
          seen.add(ident);
          collected.push({
            identifier: ident,
            encoded: ident,
            title: `Bench Track ${collected.length + 1}`,
            author: `Artist ${(collected.length % 10) + 1}`,
            durationMs: 180000,
            uri: `https://music.youtube.com/watch?v=${id}`,
            artworkUrl: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
            source: 'youtube',
            isStream: false,
            isSeekable: true,
          });
        }

        let playingLocal = false;
        if (invoke) {
          // Seed favorites + playlist via backend commands so Library has 85+ real rows
          const pl = (await invoke('playlists_create', { name: 'Bench 85', description: 'RAM forensics' }).catch(() => null)) as { id?: string } | null;
          if (pl?.id) {
            await invoke('playlists_add_tracks', { playlistId: pl.id, tracks: collected.slice(0, 85) }).catch(() => undefined);
          }
          for (const t of collected.slice(0, 30)) {
            await invoke('favorites_toggle', { track: t }).catch(() => undefined);
          }
          // Start real 48 kHz WASAPI playback with our generated stereo WAV file
          const localTrack = {
            identifier: 'local:bench-track',
            encoded: 'local:bench-track',
            title: 'Bench 48kHz Stereo',
            author: 'Spotibai Bench',
            durationMs: 150000,
            uri: localWav,
            artworkUrl: collected[0]?.artworkUrl ?? null,
            source: 'local',
            localPath: localWav,
            isStream: false,
            isSeekable: true,
          };
          await invoke('audio_load_and_play', {
            track: localTrack,
            trackKey: 'bench-local-1',
            startPaused: false,
            startPositionMs: 0,
          }).catch(() => undefined);
          playingLocal = true;
        }
        return { tracksSeeded: collected.length, playingLocal, sampleUrls: collected.slice(0, 85).map((t) => t.artworkUrl).filter(Boolean) };
      },
      { ids: fallbackIds, localWav: wavPath },
    );

    // Navigate Home -> Search -> Artist -> Library and scroll to decode 80+ remote covers
    const clickNav = async (labelTxt: string) => {
      await mainPage.evaluate((lbl) => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').trim() === lbl || (b.textContent || '').trim().includes(lbl),
        );
        btn?.click();
      }, labelTxt);
      await mainPage.waitForTimeout(700);
    };

    await clickNav('Home');
    await clickNav('Search');
    await mainPage.evaluate(async () => {
      const input = document.querySelector('input[type="text"], input[type="search"]') as HTMLInputElement | null;
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'lofi');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
    });
    await mainPage.waitForTimeout(1600);
    await clickNav('Library');
    await mainPage.evaluate(async () => {
      const scrollers = Array.from(document.querySelectorAll('.rz-scroll'));
      for (const el of scrollers) {
        for (let step = 0; step < 5; step++) {
          el.scrollTop = (el.scrollHeight / 5) * step;
          await new Promise((r) => setTimeout(r, 120));
        }
        el.scrollTop = 0;
      }
    });
    await mainPage.waitForTimeout(1200);

    // Also open Bench 85 playlist and load all 85+ cover candidates via real artwork pipeline in the DOM
    await mainPage.evaluate(async () => {
      const plBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent || '').includes('Bench 85'),
      );
      plBtn?.click();
    });
    await mainPage.waitForTimeout(800);
    // Load 80+ remote thumbnails using the exact same sizing rules as ArtworkImage
    const galleryLoaded = await mainPage.evaluate(async (urls: string[]) => {
      let host = document.getElementById('__bench-art-grid');
      if (!host) {
        host = document.createElement('div');
        host.id = '__bench-art-grid';
        host.style.cssText = 'position:fixed;right:0;bottom:0;width:480px;height:360px;overflow:auto;opacity:0.01;pointer-events:none;z-index:1;display:grid;grid-template-columns:repeat(8,1fr);gap:2px;';
        document.body.appendChild(host);
      }
      host.innerHTML = '';
      // Detect whether this build exposes spotibai://remote-art
      let useProxy = false;
      if (urls[0]) {
        try {
          const r = await fetch(`http://spotibai.localhost/remote-art?url=${encodeURIComponent(urls[0])}&size=160`);
          useProxy = r.ok;
        } catch {
          useProxy = false;
        }
      }
      const promises: Promise<void>[] = [];
      for (const raw of urls.slice(0, 82)) {
        let u = raw;
        if (useProxy) {
          if (/lh3\.googleusercontent\.com|yt3\.ggpht\.com/i.test(raw)) {
            u = raw.replace(/=(?:w\d+-h\d+|s\d+)[^/?#]*$/i, '=w120-h120-l90-rj');
          } else {
            const yt = raw.match(/\/(?:vi|vi_webp)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
            const src = yt ? `https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg` : raw;
            u = `http://spotibai.localhost/remote-art?url=${encodeURIComponent(src)}&size=160`;
          }
        }
        const img = document.createElement('img');
        img.width = 180;
        img.height = 180;
        img.style.cssText = 'width:56px;height:56px;object-fit:cover;';
        img.decoding = 'async';
        const p = new Promise<void>((res) => {
          const timer = setTimeout(res, 3500);
          img.onload = () => { clearTimeout(timer); res(); };
          img.onerror = () => { clearTimeout(timer); res(); };
        });
        img.src = u;
        host.appendChild(img);
        promises.push(p);
      }
      await Promise.all(promises);

      // Exercise native pastel theme extraction across 10 covers when available
      const api = window.reZero;
      if (api?.extractPastelTheme) {
        for (const raw of urls.slice(0, 10)) {
          let u = raw;
          if (useProxy) {
            if (/lh3\.googleusercontent\.com|yt3\.ggpht\.com/i.test(raw)) {
              u = raw.replace(/=(?:w\d+-h\d+|s\d+)[^/?#]*$/i, '=w120-h120-l90-rj');
            } else {
              const yt = raw.match(/\/(?:vi|vi_webp)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
              const src = yt ? `https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg` : raw;
              u = `http://spotibai.localhost/remote-art?url=${encodeURIComponent(src)}&size=160`;
            }
          }
          await api.extractPastelTheme(u).catch(() => null);
        }
      }
      return host.querySelectorAll('img').length;
    }, (seedRes.sampleUrls as string[]).slice(0, 82));

    await mainPage.waitForTimeout(1000);
    const s2Tree = sampleProcessTree(hostPid);
    const s2Cdp = await inspectCdpDomAndLayers(mainPage);
    printScenarioLine('S2 Active+80 Art+Audio', s2Tree);

    // Scenario 3: Unfocused / Occluded (cover behind maximized topmost WinForms window while audio plays)
    coverProc = spawnCoverWindow((occludeSec + 4) * 1000);
    const occCpu0 = sampleProcessTree(hostPid);
    const occStart = Date.now();
    await new Promise((r) => setTimeout(r, occludeSec * 1000));
    const s3Tree = sampleProcessTree(hostPid);
    const occElapsed = Math.max(0.1, (Date.now() - occStart) / 1000);
    const s3CpuPct = Math.max(0, round(((s3Tree.totalCpuSec - occCpu0.totalCpuSec) / (occElapsed * cores)) * 100, 2));
    try { coverProc.kill(); } catch { /* ignore */ }
    coverProc = null;
    printScenarioLine(`S3 Occluded (${occludeSec}s)`, s3Tree);

    // Scenario 4: Minimized / Hidden (48 kHz WASAPI playback continues natively in Rust)
    setWindowState(hostPid, 'minimize');
    await new Promise((r) => setTimeout(r, 4000)); // let TrySuspend debounce (2.5s) + trim settle
    const minCpu0 = sampleProcessTree(hostPid);
    const minStart = Date.now();
    await new Promise((r) => setTimeout(r, Math.max(1000, (minimizeSec - 4) * 1000)));
    const s4Tree = sampleProcessTree(hostPid);
    const minElapsed = Math.max(0.1, (Date.now() - minStart) / 1000);
    const s4CpuPct = Math.max(0, round(((s4Tree.totalCpuSec - minCpu0.totalCpuSec) / (minElapsed * cores)) * 100, 2));
    printScenarioLine(`S4 Minimized (${minimizeSec}s)`, s4Tree);

    // Check backend log for MemoryTier / Occlusion / TrySuspend status if written
    const logPath = path.join(tempDir, 'data', 'spotibai-backend.log');
    let trySuspendLog: string[] = [];
    if (fs.existsSync(logPath)) {
      trySuspendLog = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((l) => /MemoryTier|Occlu|TrySuspend|suspend/i.test(l)).slice(-20);
    }

    const report = {
      label,
      mode: 'realworld-4-scenario',
      timestamp: new Date().toISOString(),
      exePath,
      exeSizeMb: fileSizeMb,
      enableSuspend,
      seedSummary: { tracksSeeded: seedRes.tracksSeeded, playingLocal: seedRes.playingLocal, galleryImgsAttempted: galleryLoaded },
      scenarios: {
        s1_cold_launch: { launchToReadyMs, ...summarizeTree(s1Tree), cdp: s1Cdp },
        s2_active_browsing_playback: { ...summarizeTree(s2Tree), cdp: s2Cdp },
        s3_unfocused_occluded: { durationSec: occludeSec, cpuAvgPct: s3CpuPct, ...summarizeTree(s3Tree) },
        s4_minimized_playing: { durationSec: minimizeSec, cpuAvgPct: s4CpuPct, ...summarizeTree(s4Tree), trySuspendLog },
      },
    };

    console.log('\n--- 4-Scenario Real-World JSON ---');
    console.log(JSON.stringify(report, null, 2));
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    }
  } finally {
    if (coverProc) {
      try { coverProc.kill(); } catch { /* ignore */ }
    }
    if (browser) await browser.close().catch(() => undefined);
    killProcessTree(hostPid);
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main(): Promise<void> {
  const exePath = parseArg('exe', DEFAULT_EXE);
  const label = parseArg('label', 'phase2');
  const outPath = parseArg('out', '');
  const enableSuspend = parseArg('suspend', '1') === '1';
  const scenarios = parseArg('scenarios', 'default');

  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable not found: ${exePath}`);
  }

  if (scenarios === 'realworld') {
    const occludeSec = Number.parseInt(parseArg('occlude-sec', '30'), 10) || 30;
    const minimizeSec = Number.parseInt(parseArg('minimize-sec', '30'), 10) || 30;
    await runRealWorldScenarios(exePath, label, outPath, enableSuspend, occludeSec, minimizeSec);
    return;
  }

  const startupRuns = Number.parseInt(parseArg('startup-runs', '5'), 10) || 5;
  const idleSec = Number.parseInt(parseArg('idle-sec', '15'), 10) || 15;
  const cdpAudit = parseArg('cdp-audit', '1') === '1';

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

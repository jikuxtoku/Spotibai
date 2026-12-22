import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { _electron as electron, type CDPSession, type ElectronApplication, type Page } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const PACKAGED_EXE = path.join(REPO_ROOT, 'dist', 'win-unpacked', 'Spotibai.exe');

interface ProcSnapshot {
  pid: number;
  type: string;
  serviceName: string;
  cpuPct: number;
  workingSetMb: number;
  privateWsMb: number;
}

interface SamplePoint {
  ts: number;
  totalCpuPct: number;
  cpuByRole: Record<string, number>;
  gpuTotalPct: number;
  gpuDedicatedMb: number;
  gpuSharedMb: number;
  totalPrivateWsMb: number;
  gpuPrivateWsMb: number;
}

interface FrameHealth {
  fps: number;
  rafCount: number;
  droppedFramesOver24ms: number;
  frameTimeP50Ms: number;
  frameTimeP95Ms: number;
  frameTimeMaxMs: number;
  longTasks50: number;
  longTasks100: number;
  maxLongTaskMs: number;
  layoutsPerSec: number;
  recalcStylesPerSec: number;
  taskDurationMsPerSec: number;
  paintCountDelta: number;
}

interface ScenarioResult {
  id: number;
  name: string;
  durationSec: number;
  cpuAvgPct: number;
  cpuP95Pct: number;
  cpuMaxPct: number;
  cpuByRoleAvg: Record<string, number>;
  gpuAvgPct: number;
  gpuP95Pct: number;
  gpuMaxPct: number;
  gpuDedicatedMbAvg: number;
  gpuDedicatedMbPeak: number;
  gpuSharedMbAvg: number;
  privateWsMbAvg: number;
  privateWsMbPeak: number;
  frameHealth: FrameHealth;
  extra: Record<string, unknown>;
  sampleCount: number;
}

interface GpuFeatureReport {
  featureStatus: Record<string, string>;
  softwareFallbackDetected: boolean;
  gpuInfoSnippet: string;
}

interface PerfBenchReport {
  label: string;
  timestamp: string;
  executablePath: string;
  durationPerScenarioSec: number;
  hardware: {
    cpu: string;
    cores: number;
    ramGb: number;
    gpu: string[];
    display: string;
    os: string;
  };
  gpuStatus: GpuFeatureReport;
  scenarios: ScenarioResult[];
}

function parseArgString(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

function parseArgInt(name: string, fallback: number): number {
  const raw = parseArgString(name, '');
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseScenarioList(): number[] {
  const raw = parseArgString('scenarios', '');
  if (!raw) return [1, 2, 3, 4, 5, 6, 7, 8, 9];
  return raw
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => n >= 1 && n <= 9);
}

function round(v: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Generates a real 1920x1080 gradient RGB PNG with rich color detail so blur & palette
 * extraction execute real pixel workloads with zero external dependencies.
 */
function generateGradientPng(
  width: number,
  height: number,
  c1: [number, number, number],
  c2: [number, number, number],
  c3: [number, number, number],
): Buffer {
  const rowSize = 1 + width * 3;
  const raw = Buffer.allocUnsafe(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const ty = y / Math.max(1, height - 1);
    const offset = y * rowSize;
    raw[offset] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const tx = x / Math.max(1, width - 1);
      const px = offset + 1 + x * 3;
      const radial = Math.max(0, 1 - Math.hypot(tx - 0.35, ty - 0.4) * 1.4);
      const r = Math.min(255, Math.round(c1[0] * (1 - tx) + c2[0] * tx + (c3[0] - 80) * radial * 0.55));
      const g = Math.min(255, Math.round(c1[1] * (1 - ty) + c2[1] * ty + (c3[1] - 80) * radial * 0.55));
      const b = Math.min(255, Math.round(c1[2] * (0.5 + 0.5 * tx) + c2[2] * (0.5 - 0.5 * ty) + c3[2] * radial * 0.5));
      raw[px] = Math.max(0, r);
      raw[px + 1] = Math.max(0, g);
      raw[px + 2] = Math.max(0, b);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Writes a deterministic 180-second 48 kHz 16-bit mono WAV file (~17.28 MB)
 * so LocalAudioEngine executes full 48 kHz Web Audio + Range seeking with zero network noise.
 */
function writeTestWav(filePath: string, durationSec = 180, sampleRate = 48000): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const numSamples = durationSec * sampleRate;
  const dataBytes = numSamples * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    // Gentle musical triad with slow amplitude envelope so AnalyserNode sees lively wave data
    const env = 0.35 + 0.25 * Math.sin(2 * Math.PI * 1.4 * t);
    const s =
      env *
      (0.55 * Math.sin(2 * Math.PI * 220 * t) +
        0.3 * Math.sin(2 * Math.PI * 329.63 * t) +
        0.15 * Math.sin(2 * Math.PI * 440 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 12000))), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function queryReferenceHardware(): PerfBenchReport['hardware'] {
  if (process.platform !== 'win32') {
    return {
      cpu: os.cpus()[0]?.model ?? 'unknown',
      cores: os.cpus().length,
      ramGb: round(os.totalmem() / 1024 ** 3, 1),
      gpu: [],
      display: 'unknown',
      os: os.release(),
    };
  }
  const script = `
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name, NumberOfCores, NumberOfLogicalProcessors
    $gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) (drv $($_.DriverVersion))" })
    $disp = Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution } | Select-Object -First 1
    $os = Get-CimInstance Win32_OperatingSystem | Select-Object -First 1 Caption, Version, BuildNumber
    @{
      cpu = "$($cpu.Name) ($($cpu.NumberOfCores)c/$($cpu.NumberOfLogicalProcessors)t)"
      cores = [int]$cpu.NumberOfLogicalProcessors
      gpu = $gpus
      display = "$($disp.CurrentHorizontalResolution)x$($disp.CurrentVerticalResolution) @ $($disp.CurrentRefreshRate) Hz"
      os = "$($os.Caption) Build $($os.BuildNumber) ($($os.Version))"
    } | ConvertTo-Json -Compress
  `;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12000,
  });
  try {
    const parsed = JSON.parse((res.stdout || '').trim()) as {
      cpu: string;
      cores: number;
      gpu: string[];
      display: string;
      os: string;
    };
    return {
      cpu: parsed.cpu || os.cpus()[0]?.model || 'unknown',
      cores: parsed.cores || os.cpus().length,
      ramGb: round(os.totalmem() / 1024 ** 3, 1),
      gpu: Array.isArray(parsed.gpu) ? parsed.gpu : [],
      display: parsed.display || 'unknown',
      os: parsed.os || os.release(),
    };
  } catch {
    return {
      cpu: os.cpus()[0]?.model ?? 'unknown',
      cores: os.cpus().length,
      ramGb: round(os.totalmem() / 1024 ** 3, 1),
      gpu: [],
      display: 'unknown',
      os: os.release(),
    };
  }
}

interface WinCountersSample {
  gpuTotalPct: number;
  gpuDedicatedMb: number;
  gpuSharedMb: number;
  privateWsByPid: Record<number, number>;
}

/**
 * Queries Windows GPU Engine %, GPU Process Memory (Dedicated/Shared VRAM),
 * and Private Working Set across all Spotibai PIDs in one lightweight PowerShell call.
 */
function sampleWindowsCounters(pids: number[]): WinCountersSample {
  if (process.platform !== 'win32' || pids.length === 0) {
    return { gpuTotalPct: 0, gpuDedicatedMb: 0, gpuSharedMb: 0, privateWsByPid: {} };
  }
  const pidList = pids.join(',');
  const psScript = `
    $pids = @(${pidList})
    $pidSet = [System.Collections.Generic.HashSet[int]]::new()
    foreach ($p in $pids) { [void]$pidSet.Add([int]$p) }
    $gpuPct = 0.0
    try {
      $eng = (Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples
      if ($eng) {
        foreach ($s in $eng) {
          if ($s.InstanceName -match 'pid_(\\d+)_' -and $pidSet.Contains([int]$Matches[1])) {
            $gpuPct += [double]$s.CookedValue
          }
        }
      }
    } catch {}
    $ded = 0.0; $sh = 0.0
    try {
      $mem = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue
      if ($mem) {
        foreach ($m in $mem) {
          if ($m.Name -match 'pid_(\\d+)_' -and $pidSet.Contains([int]$Matches[1])) {
            $ded += [double]$m.DedicatedUsage
            $sh += [double]$m.SharedUsage
          }
        }
      }
    } catch {}
    $pws = @{}
    try {
      $procs = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue | Where-Object { $pidSet.Contains([int]$_.IDProcess) }
      foreach ($pr in $procs) {
        $pws[[string]$pr.IDProcess] = [math]::Round([double]$pr.WorkingSetPrivate / 1MB, 2)
      }
    } catch {}
    @{
      gpuTotalPct = [math]::Round($gpuPct, 2)
      gpuDedicatedMb = [math]::Round($ded / 1MB, 2)
      gpuSharedMb = [math]::Round($sh / 1MB, 2)
      privateWsByPid = $pws
    } | ConvertTo-Json -Compress
  `;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12000,
  });
  try {
    const parsed = JSON.parse((res.stdout || '').trim()) as {
      gpuTotalPct?: number;
      gpuDedicatedMb?: number;
      gpuSharedMb?: number;
      privateWsByPid?: Record<string, number>;
    };
    const privateWsByPid: Record<number, number> = {};
    if (parsed.privateWsByPid) {
      for (const [k, v] of Object.entries(parsed.privateWsByPid)) {
        privateWsByPid[Number.parseInt(k, 10)] = Number(v) || 0;
      }
    }
    return {
      gpuTotalPct: Number(parsed.gpuTotalPct) || 0,
      gpuDedicatedMb: Number(parsed.gpuDedicatedMb) || 0,
      gpuSharedMb: Number(parsed.gpuSharedMb) || 0,
      privateWsByPid,
    };
  } catch {
    return { gpuTotalPct: 0, gpuDedicatedMb: 0, gpuSharedMb: 0, privateWsByPid: {} };
  }
}

function classifyProcRole(p: ProcSnapshot): string {
  if (p.type === 'Browser') return 'main';
  if (p.type === 'GPU') return 'gpu';
  if (p.type === 'Tab') return 'renderer';
  if (p.type === 'Utility') return p.serviceName ? `utility:${p.serviceName.toLowerCase().replace(/\s+/g, '_')}` : 'utility';
  return p.type.toLowerCase();
}

async function sampleOnce(app: ElectronApplication): Promise<SamplePoint> {
  const raw = await app.evaluate(({ app: electronApp }) => {
    return electronApp.getAppMetrics().map((m) => ({
      pid: m.pid,
      type: String(m.type),
      serviceName: m.serviceName || '',
      cpuPct: m.cpu?.percentCPUUsage ?? 0,
      workingSetMb: (m.memory?.workingSetSize ?? 0) / 1024,
    }));
  });
  const winCounters = sampleWindowsCounters(raw.map((r) => r.pid));
  const cpuByRole: Record<string, number> = {};
  let totalCpuPct = 0;
  let totalPrivateWsMb = 0;
  let gpuPrivateWsMb = 0;

  for (const r of raw) {
    const role = classifyProcRole({
      ...r,
      privateWsMb: 0,
    });
    totalCpuPct += r.cpuPct;
    cpuByRole[role] = round((cpuByRole[role] ?? 0) + r.cpuPct, 2);
    const pws = winCounters.privateWsByPid[r.pid] ?? r.workingSetMb;
    totalPrivateWsMb += pws;
    if (r.type === 'GPU') gpuPrivateWsMb += pws;
  }

  return {
    ts: Date.now(),
    totalCpuPct: round(totalCpuPct, 2),
    cpuByRole,
    gpuTotalPct: round(winCounters.gpuTotalPct, 2),
    gpuDedicatedMb: round(winCounters.gpuDedicatedMb, 2),
    gpuSharedMb: round(winCounters.gpuSharedMb, 2),
    totalPrivateWsMb: round(totalPrivateWsMb, 2),
    gpuPrivateWsMb: round(gpuPrivateWsMb, 2),
  };
}

async function installPerfProbe(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const w = window;
    if (w.__perfProbe) {
      if (w.__perfProbe.rafId !== null) cancelAnimationFrame(w.__perfProbe.rafId);
      if (w.__perfProbe.observer) w.__perfProbe.observer.disconnect();
      if (w.__perfProbe.paintObserver) w.__perfProbe.paintObserver.disconnect();
    }
    const probe = {
      rafDeltas: [],
      rafCount: 0,
      longTasks: [],
      running: true,
      lastRaf: performance.now(),
      paintCount: 0,
      rafId: null,
      observer: null,
      paintObserver: null,
    };
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          probe.longTasks.push(entry.duration);
        }
      });
      obs.observe({ type: 'longtask', buffered: false });
      probe.observer = obs;
    } catch {}
    try {
      const pObs = new PerformanceObserver((list) => {
        probe.paintCount += list.getEntries().length;
      });
      pObs.observe({ type: 'paint', buffered: false });
      probe.paintObserver = pObs;
    } catch {}
    const step = (now) => {
      if (!probe.running) return;
      const dt = now - probe.lastRaf;
      probe.lastRaf = now;
      if (probe.rafCount > 0 && probe.rafDeltas.length < 4000) {
        probe.rafDeltas.push(dt);
      }
      probe.rafCount += 1;
      probe.rafId = requestAnimationFrame(step);
    };
    probe.rafId = requestAnimationFrame(step);
    w.__perfProbe = probe;
  })()`);
}

async function stopAndReadPerfProbe(
  page: Page,
  cdp: CDPSession,
  startMetrics: Record<string, number>,
  elapsedSec: number,
): Promise<FrameHealth> {
  const probeData = await page.evaluate(() => {
    const w = window as unknown as {
      __perfProbe?: {
        rafDeltas: number[];
        rafCount: number;
        longTasks: number[];
        running: boolean;
        rafId: number | null;
        paintCount: number;
        observer: PerformanceObserver | null;
        paintObserver: PerformanceObserver | null;
      };
    };
    const p = w.__perfProbe;
    if (!p) {
      return { rafDeltas: [], rafCount: 0, longTasks: [], paintCount: 0 };
    }
    p.running = false;
    if (p.rafId !== null) cancelAnimationFrame(p.rafId);
    p.observer?.disconnect();
    p.paintObserver?.disconnect();
    const out = {
      rafDeltas: p.rafDeltas.slice(),
      rafCount: p.rafCount,
      longTasks: p.longTasks.slice(),
      paintCount: p.paintCount,
    };
    delete w.__perfProbe;
    return out;
  });
  const endMetrics = await getCdpMetricsMap(cdp);
  const dt = Math.max(0.5, elapsedSec);
  const avgFrameMs = mean(probeData.rafDeltas);
  const fps = avgFrameMs > 0 ? round(1000 / avgFrameMs, 1) : 0;
  const dropped = probeData.rafDeltas.filter((d) => d > 24).length;
  const long50 = probeData.longTasks.filter((d) => d >= 50).length;
  const long100 = probeData.longTasks.filter((d) => d >= 100).length;
  const maxLong = probeData.longTasks.length > 0 ? Math.max(...probeData.longTasks) : 0;

  return {
    fps,
    rafCount: probeData.rafCount,
    droppedFramesOver24ms: dropped,
    frameTimeP50Ms: round(percentile(probeData.rafDeltas, 50), 2),
    frameTimeP95Ms: round(percentile(probeData.rafDeltas, 95), 2),
    frameTimeMaxMs: round(probeData.rafDeltas.length ? Math.max(...probeData.rafDeltas) : 0, 2),
    longTasks50: long50,
    longTasks100: long100,
    maxLongTaskMs: round(maxLong, 1),
    layoutsPerSec: round(((endMetrics.LayoutCount ?? 0) - (startMetrics.LayoutCount ?? 0)) / dt, 2),
    recalcStylesPerSec: round(
      ((endMetrics.RecalcStyleCount ?? 0) - (startMetrics.RecalcStyleCount ?? 0)) / dt,
      2,
    ),
    taskDurationMsPerSec: round(
      (((endMetrics.TaskDuration ?? 0) - (startMetrics.TaskDuration ?? 0)) * 1000) / dt,
      2,
    ),
    paintCountDelta: probeData.paintCount,
  };
}

async function getCdpMetricsMap(cdp: CDPSession): Promise<Record<string, number>> {
  const res = (await cdp.send('Performance.getMetrics')) as {
    metrics: Array<{ name: string; value: number }>;
  };
  const map: Record<string, number> = {};
  for (const m of res.metrics) map[m.name] = m.value;
  return map;
}

/**
 * Counts how many active animations (CSS animations + Web Animations API) are running right now.
 * Zero running infinite animations is the smoking-gun check for Zero-Frame Idle.
 */
async function countActiveAnimations(page: Page): Promise<{ total: number; infinite: number; samples: string[] }> {
  return page.evaluate(() => {
    const anims = document.getAnimations({ subtree: true }).filter((a) => a.playState === 'running');
    const infiniteAnims = anims.filter((a) => a.effect?.getComputedTiming().iterations === Infinity);
    const samples = infiniteAnims.slice(0, 8).map((a) => {
      const target = (a.effect as KeyframeEffect | null)?.target as HTMLElement | null;
      const cls = target?.className ? String(target.className).slice(0, 48) : target?.tagName ?? 'node';
      const name = (a as CSSAnimation).animationName || a.id || 'anim';
      return `${name}(${cls})`;
    });
    return { total: anims.length, infinite: infiniteAnims.length, samples };
  });
}

function summarizeScenario(
  id: number,
  name: string,
  durationSec: number,
  samples: SamplePoint[],
  frameHealth: FrameHealth,
  extra: Record<string, unknown> = {},
): ScenarioResult {
  const cpuTotals = samples.map((s) => s.totalCpuPct);
  const gpuTotals = samples.map((s) => s.gpuTotalPct);
  const gpuDed = samples.map((s) => s.gpuDedicatedMb);
  const gpuSh = samples.map((s) => s.gpuSharedMb);
  const pws = samples.map((s) => s.totalPrivateWsMb);

  const roles = new Set<string>();
  for (const s of samples) {
    for (const r of Object.keys(s.cpuByRole)) roles.add(r);
  }
  const cpuByRoleAvg: Record<string, number> = {};
  for (const r of roles) {
    cpuByRoleAvg[r] = round(mean(samples.map((s) => s.cpuByRole[r] ?? 0)), 2);
  }

  return {
    id,
    name,
    durationSec: round(durationSec, 1),
    cpuAvgPct: round(mean(cpuTotals), 2),
    cpuP95Pct: round(percentile(cpuTotals, 95), 2),
    cpuMaxPct: round(cpuTotals.length ? Math.max(...cpuTotals) : 0, 2),
    cpuByRoleAvg,
    gpuAvgPct: round(mean(gpuTotals), 2),
    gpuP95Pct: round(percentile(gpuTotals, 95), 2),
    gpuMaxPct: round(gpuTotals.length ? Math.max(...gpuTotals) : 0, 2),
    gpuDedicatedMbAvg: round(mean(gpuDed), 1),
    gpuDedicatedMbPeak: round(gpuDed.length ? Math.max(...gpuDed) : 0, 1),
    gpuSharedMbAvg: round(mean(gpuSh), 1),
    privateWsMbAvg: round(mean(pws), 1),
    privateWsMbPeak: round(pws.length ? Math.max(...pws) : 0, 1),
    frameHealth,
    extra,
    sampleCount: samples.length,
  };
}

async function sampleWindow(
  app: ElectronApplication,
  page: Page,
  cdp: CDPSession,
  durationSec: number,
  options?: { measureRaf?: boolean; onTick?: (elapsedSec: number) => Promise<void> },
): Promise<{ samples: SamplePoint[]; frameHealth: FrameHealth }> {
  const startMetrics = await getCdpMetricsMap(cdp);
  if (options?.measureRaf !== false) {
    await installPerfProbe(page);
  }
  // Prime Electron CPU delta counter before sampling
  await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics());
  const samples: SamplePoint[] = [];
  const startedAt = Date.now();
  const deadline = startedAt + durationSec * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (options?.onTick) {
      await options.onTick((Date.now() - startedAt) / 1000);
    }
    const sample = await sampleOnce(app);
    samples.push(sample);
  }

  const elapsedSec = (Date.now() - startedAt) / 1000;
  const frameHealth =
    options?.measureRaf !== false
      ? await stopAndReadPerfProbe(page, cdp, startMetrics, elapsedSec)
      : {
          fps: 0,
          rafCount: 0,
          droppedFramesOver24ms: 0,
          frameTimeP50Ms: 0,
          frameTimeP95Ms: 0,
          frameTimeMaxMs: 0,
          longTasks50: 0,
          longTasks100: 0,
          maxLongTaskMs: 0,
          layoutsPerSec: 0,
          recalcStylesPerSec: 0,
          taskDurationMsPerSec: 0,
          paintCountDelta: 0,
        };

  return { samples, frameHealth };
}

async function inspectGpuStatus(app: ElectronApplication): Promise<GpuFeatureReport> {
  const featureStatus = (await app.evaluate(({ app: electronApp }) => {
    const raw = electronApp.getGPUFeatureStatus();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = String(v);
    return out;
  })) as Record<string, string>;

  const gpuInfoRaw = await app.evaluate(async ({ app: electronApp }) => {
    try {
      const info = await electronApp.getGPUInfo('basic');
      return JSON.stringify(info).slice(0, 800);
    } catch (e) {
      return String(e);
    }
  });

  const comp = (featureStatus.gpu_compositing || '').toLowerCase();
  const rast = (featureStatus.rasterization || '').toLowerCase();
  const webgl = (featureStatus.webgl || '').toLowerCase();
  const softwareFallbackDetected =
    comp.includes('software') ||
    comp.includes('disabled') ||
    rast.includes('software') ||
    rast.includes('disabled') ||
    webgl.includes('software');

  return { featureStatus, softwareFallbackDetected, gpuInfoSnippet: gpuInfoRaw };
}

async function waitForMainPage(app: ElectronApplication, timeoutMs = 20000): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const windows = app.windows();
    for (const w of windows) {
      const url = w.url();
      if (!url.includes('mode=splash') && !url.includes('mode=mini')) {
        const visible = await app
          .evaluate(({ BrowserWindow }) => {
            return BrowserWindow.getAllWindows().some(
              (win) => !win.isDestroyed() && win.getBounds().width >= 900 && win.isVisible(),
            );
          })
          .catch(() => false);
        if (visible) return w;
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Timed out waiting for packaged Spotibai main window to reveal.');
}

async function seedViaApi(
  page: Page,
  musicDir: string,
  bgAFileName: string,
  bgBFileName: string,
): Promise<{ profileBId: string; localTrackTitle: string; bridgeUrl: string; bridgeToken: string }> {
  const runtime = await page.evaluate(async () => {
    const info = await window.reZero.audioSource.getRuntimeUrl();
    return info;
  });
  const baseUrl = runtime.bridgeUrl;
  const token = runtime.bridgeToken;

  const headers = {
    'Content-Type': 'application/json',
    'X-Kaijin-Token': token,
  };

  // Point local music folder at our deterministic test WAV dir & rescan
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ musicDir }),
  }).catch(() => undefined);

  const rescanRes = await fetch(`${baseUrl}/api/local/rescan`, {
    method: 'POST',
    headers,
  }).catch(() => null);
  if (!rescanRes || !rescanRes.ok) {
    console.warn(
      `[perf-bench] Warning: POST /api/local/rescan returned ${rescanRes ? rescanRes.status : 'network error'}`,
    );
  }

  // Seed 250 synthetic favorites + playlist tracks for Scenario 8 scrolling
  const seedCount = 250;
  const syntheticTracks = Array.from({ length: seedCount }, (_, i) => ({
    encoded: '',
    identifier: `local:perf-seed-${String(i + 1).padStart(3, '0')}.wav`,
    title: `Perf Track ${String(i + 1).padStart(3, '0')} — Benchmark Mix`,
    author: `Bench Artist ${(i % 12) + 1}`,
    durationMs: 180_000,
    isStream: false,
    isSeekable: true,
    uri: null,
    artworkUrl: null,
    source: 'local',
    isrc: null,
    localPath: 'perf-bench-track.wav',
    requester: null,
  }));

  // Create a 250-track playlist in a single request
  const plRes = await fetch(`${baseUrl}/api/playlists`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Perf 250 List', description: 'Benchmark scrolling dataset' }),
  });
  const pl = (await plRes.json()) as { id?: string };
  if (pl.id) {
    for (let i = 0; i < syntheticTracks.length; i += 50) {
      await fetch(`${baseUrl}/api/playlists/${pl.id}/tracks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tracks: syntheticTracks.slice(i, i + 50) }),
      });
    }
  }

  // Also add first 60 to Favorites & record a couple history entries so Home & Library are populated
  for (const t of syntheticTracks.slice(0, 60)) {
    await fetch(`${baseUrl}/api/favorites/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ track: t }),
    });
  }
  for (const t of syntheticTracks.slice(0, 8)) {
    await fetch(`${baseUrl}/api/library/history/record`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ track: t, origin: 're-zero' }),
    });
  }

  // Configure Default Profile with Frosted Glass Dark + custom blurred background A + film-grain texture
  await page.evaluate(
    async ({ bgA }) => {
      await window.reZero.preferences.set({
        theme: 'glass-dark',
        windowOpacity: 88,
        blurIntensity: 16,
        dynamicTintEnabled: true,
        dynamicTintIntensity: 65,
        texturePreset: 'film-grain',
        textureIntensity: 40,
        performanceMode: false,
        efficiencyMode: 'auto',
        autoGamingMode: true,
        minimizeToTray: false,
        customBackground: {
          enabled: true,
          imageFileName: bgA,
          positionX: 50,
          positionY: 50,
          zoom: 100,
          blurPx: 14,
          dimPercent: 35,
          autoColorSync: true,
          accentOverride: null,
          surfaceOverride: null,
          textOverride: null,
          extractedPalette: {
            accent: '#38BDF8',
            accentStrong: '#0284C7',
            surfaceTint: '#0C1824',
            textPrimary: '#F5F5F7',
            textMuted: '#B0B8C8',
            contrastRatio: 11.2,
            isDark: true,
          },
        },
      });
    },
    { bgA: bgAFileName },
  );

  // Create Profile B with distinct custom background B (written by caller after ID known or copied)
  const profileB = await page.evaluate(
    async ({ bgB }) => {
      const created = await window.reZero.profiles.create({
        name: 'Bench B',
        avatarColor: '#F472B6',
      });
      await window.reZero.profiles.switch(created.profile.id);
      await window.reZero.preferences.set({
        theme: 'glass-dark',
        texturePreset: 'topographic',
        textureIntensity: 35,
        blurIntensity: 16,
        performanceMode: false,
        customBackground: {
          enabled: true,
          imageFileName: bgB,
          positionX: 50,
          positionY: 50,
          zoom: 100,
          blurPx: 14,
          dimPercent: 38,
          autoColorSync: true,
          accentOverride: null,
          surfaceOverride: null,
          textOverride: null,
          extractedPalette: {
            accent: '#F472B6',
            accentStrong: '#DB2777',
            surfaceTint: '#1F1020',
            textPrimary: '#F5F5F7',
            textMuted: '#C8B0C4',
            contrastRatio: 10.6,
            isDark: true,
          },
        },
      });
      await window.reZero.profiles.switch('default');
      return created.profile.id;
    },
    { bgB: bgBFileName },
  );

  return { profileBId: profileB, localTrackTitle: 'perf-bench-track', bridgeUrl: baseUrl, bridgeToken: token };
}

async function isLocalPlaybackActive(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const audio = document.querySelector('audio');
    if (audio && !audio.paused) return true;
    return Boolean(document.querySelector('footer button[aria-label="Pause"]'));
  });
}

async function enableTrackLoop(page: Page): Promise<void> {
  const loopBtn = page.locator('footer button[aria-label="Cycle repeat mode"]').first();
  if (!(await loopBtn.isVisible().catch(() => false))) return;
  for (let i = 0; i < 2; i += 1) {
    const title = (await loopBtn.getAttribute('title').catch(() => '')) || '';
    if (title.includes('Loop: Track')) return;
    await loopBtn.click({ force: true });
    await page.waitForTimeout(200);
  }
}

async function startLocalTrackPlayback(page: Page): Promise<boolean> {
  // Navigate to Search -> Local PC -> click the deterministic WAV track
  const searchBtn = page.locator('button[aria-label="Search"], button[title="Search"]').first();
  if (await searchBtn.isVisible().catch(() => false)) {
    await searchBtn.click();
    await page.waitForTimeout(350);
  }
  const localTab = page.getByRole('tab', { name: /Local PC/i }).first();
  if (await localTab.isVisible().catch(() => false)) {
    await localTab.click();
    await page.waitForTimeout(400);
  }
  const rowPlay = page
    .locator('button[aria-label*="perf-bench"][aria-label*="now"], button[aria-label^="Play perf"]')
    .first();
  const anyPlay = page.locator('main button[aria-label^="Play "]').first();
  await rowPlay.or(anyPlay).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);

  if (await rowPlay.isVisible().catch(() => false)) {
    await rowPlay.click({ force: true });
  } else {
    // Fallback: double-click local track text row or click first Play button
    const textRow = page.locator('main').getByText(/perf-bench/i).first();
    if (await textRow.isVisible().catch(() => false)) {
      await textRow.dblclick({ force: true });
    } else if (await anyPlay.isVisible().catch(() => false)) {
      await anyPlay.click({ force: true });
    }
  }
  await page.locator('footer button[aria-label="Pause"]').waitFor({ state: 'visible', timeout: 6000 }).catch(() => undefined);
  await enableTrackLoop(page);
  await page.waitForTimeout(400);
  // Return to Home
  const homeBtn = page.locator('button[aria-label="Home"], button[title="Home"]').first();
  if (await homeBtn.isVisible().catch(() => false)) {
    await homeBtn.click();
    await page.waitForTimeout(500);
  }
  return isLocalPlaybackActive(page);
}

async function ensureLocalPlaybackActive(page: Page): Promise<boolean> {
  if (await isLocalPlaybackActive(page)) {
    return true;
  }
  const playBtn = page.locator('footer button[aria-label="Play"]:not([disabled])').first();
  if (await playBtn.isVisible().catch(() => false)) {
    await playBtn.click({ force: true });
    await page.locator('footer button[aria-label="Pause"]').waitFor({ state: 'visible', timeout: 3000 }).catch(() => undefined);
    if (await isLocalPlaybackActive(page)) {
      await enableTrackLoop(page);
      return true;
    }
  }
  return startLocalTrackPlayback(page);
}

async function captureScreenshots(
  app: ElectronApplication,
  page: Page,
  bucket: string,
): Promise<void> {
  const outDir = path.join(DOCS_DIR, 'perf-screenshots', bucket);
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`\n[perf-bench] Capturing 8 screenshots -> ${outDir}`);

  // 1. Home
  await page.locator('button[aria-label="Home"]').first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, 'home.png') });

  // 2. EQ / Speed popover
  const eqBtn = page.locator('footer button[aria-label*="Equalizer"]').first();
  if (await eqBtn.isVisible().catch(() => false)) {
    await eqBtn.click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(outDir, 'eq-speed.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }

  // 3. Settings
  await page.locator('button[aria-label="Settings"]').first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, 'settings.png') });

  // 4. Artist Profile (via Library track click on artist link or Home fallback)
  await page.locator('button[aria-label="Library"]').first().click();
  await page.waitForTimeout(500);
  const artistLink = page.locator('main button:has-text("Bench Artist 1")').first();
  if (await artistLink.isVisible().catch(() => false)) {
    await artistLink.click();
    await page.waitForTimeout(600);
  }
  await page.screenshot({ path: path.join(outDir, 'artist.png') });

  // 5. Quick Jump (Ctrl+K)
  await page.locator('button[aria-label="Home"]').first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(outDir, 'quick-jump.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // 6. Profile Picker (top-left avatar -> Switch Profile)
  const avatarBtn = page.locator('[data-testid="left-rail-profile-avatar"]').first();
  if (await avatarBtn.isVisible().catch(() => false)) {
    await avatarBtn.click();
    await page.waitForTimeout(250);
    const manageBtn = page.getByRole('button', { name: /Switch Profile|Manage Profiles/i }).first();
    if (await manageBtn.isVisible().catch(() => false)) {
      await manageBtn.click();
      await page.waitForTimeout(450);
    }
    await page.screenshot({ path: path.join(outDir, 'profile-picker.png') });
    // Pick Default profile back
    const defaultCard = page.getByRole('button', { name: /Default/i }).first();
    if (await defaultCard.isVisible().catch(() => false)) {
      await defaultCard.click();
      await page.waitForTimeout(500);
    } else {
      await page.keyboard.press('Escape');
    }
  }

  // 7. Mini Player
  await page.evaluate(async () => {
    await window.reZero.windowControls.setMiniMode(true);
  });
  await page.waitForTimeout(700);
  const miniPage = app.windows().find((w) => w.url().includes('mode=mini'));
  if (miniPage) {
    await miniPage.screenshot({ path: path.join(outDir, 'mini-player.png') });
  }
  await page.evaluate(async () => {
    await window.reZero.windowControls.setMiniMode(false);
  });
  await page.waitForTimeout(500);

  // 8. Splash screenshot (open isolated transient splash preview window)
  const splashSnapOk = await app.evaluate(async ({ BrowserWindow }, targetUrl: string) => {
    const win = new BrowserWindow({
      width: 300,
      height: 350,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      thickFrame: false,
      show: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    await win.loadURL(targetUrl);
    await new Promise((r) => setTimeout(r, 450));
    const img = await win.webContents.capturePage();
    win.destroy();
    return img.toPNG().toString('base64');
  }, `${page.url().split('?')[0]}?mode=splash&theme=glass-dark`);
  if (splashSnapOk) {
    fs.writeFileSync(path.join(outDir, 'splash.png'), Buffer.from(splashSnapOk, 'base64'));
  }
}

function spawnOccludingWindow(): ChildProcess | null {
  if (process.platform !== 'win32') return null;
  const ps = `
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $form = New-Object System.Windows.Forms.Form
    $form.FormBorderStyle = 'None'
    $form.WindowState = 'Maximized'
    $form.TopMost = $true
    $form.BackColor = [System.Drawing.Color]::FromArgb(18, 22, 30)
    $form.Text = 'Spotibai PerfBench Occluder'
    $form.Show()
    $form.Activate()
    Start-Sleep -Seconds 180
    $form.Close()
  `;
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], {
    stdio: 'ignore',
    windowsHide: false,
  });
  return child;
}

function buildMarkdown(report: PerfBenchReport): string {
  const lines = [
    `# Spotibai CPU, GPU & VRAM Benchmark (${report.label})`,
    '',
    `- **Timestamp:** ${report.timestamp}`,
    `- **Binary:** \`${report.executablePath}\``,
    `- **Duration / Scenario:** ${report.durationPerScenarioSec}s`,
    `- **CPU:** ${report.hardware.cpu}`,
    `- **GPU:** ${report.hardware.gpu.join(' | ')}`,
    `- **Display:** ${report.hardware.display}`,
    `- **RAM / OS:** ${report.hardware.ramGb} GB · ${report.hardware.os}`,
    `- **GPU Compositing / Rasterization:** \`${report.gpuStatus.featureStatus.gpu_compositing ?? 'n/a'}\` / \`${report.gpuStatus.featureStatus.rasterization ?? 'n/a'}\` / WebGL \`${report.gpuStatus.featureStatus.webgl ?? 'n/a'}\` (Software fallback: **${report.gpuStatus.softwareFallbackDetected ? 'YES' : 'NO'}**)`,
    '',
    '## Scenarios Summary',
    '',
    '| # | Scenario | CPU avg / p95 / max | GPU avg / p95 | VRAM Ded/Sh (MB) | Private WS (MB) | FPS (rAF) | LongTasks 50/100ms | Notes |',
    '|--:|---|---|---|---|---|---:|---:|---|',
    ...report.scenarios.map((s) => {
      const notes = Object.entries(s.extra)
        .filter(([k]) => !k.startsWith('_'))
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join('; ');
      return `| ${s.id} | ${s.name} | ${s.cpuAvgPct}% / ${s.cpuP95Pct}% / ${s.cpuMaxPct}% | ${s.gpuAvgPct}% / ${s.gpuP95Pct}% | ${s.gpuDedicatedMbAvg}/${s.gpuSharedMbAvg} (pk ${s.gpuDedicatedMbPeak}) | ${s.privateWsMbAvg} (pk ${s.privateWsMbPeak}) | ${s.frameHealth.fps} (${s.frameHealth.rafCount}) | ${s.frameHealth.longTasks50}/${s.frameHealth.longTasks100} | ${notes} |`;
    }),
    '',
    '## Per-Process CPU Breakdown (Average %)',
    '',
    '| # | Scenario | Roles |',
    '|--:|---|---|',
    ...report.scenarios.map((s) => {
      const roles = Object.entries(s.cpuByRoleAvg)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `\`${k}\`: ${v}%`)
        .join(', ');
      return `| ${s.id} | ${s.name} | ${roles} |`;
    }),
    '',
  ];
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const label = parseArgString('label', 'baseline');
  const durationSec = parseArgInt('duration', 60);
  const screenshotsBucket = parseArgString('screenshots', '');
  const selected = new Set(parseScenarioList());

  if (!fs.existsSync(PACKAGED_EXE)) {
    throw new Error(`Packaged executable not found at ${PACKAGED_EXE}. Run npm run dist first.`);
  }

  const hardware = queryReferenceHardware();
  console.log('\n====================================================================');
  console.log(`  Spotibai Packaged CPU/GPU/VRAM Benchmark (${label}, ${durationSec}s/scenario)`);
  console.log('====================================================================');
  console.log(`Hardware: ${hardware.cpu} | ${hardware.gpu.join(', ')} | ${hardware.display}`);

  const tempPortableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-perf-'));
  const dataDir = path.join(tempPortableDir, 'data');
  const musicDir = path.join(dataDir, 'music');
  const defaultBgDir = path.join(dataDir, 'profiles', 'default', 'backgrounds');
  fs.mkdirSync(defaultBgDir, { recursive: true });
  writeTestWav(path.join(musicDir, 'perf-bench-track.wav'), 180, 48000);

  const bgABuf = generateGradientPng(1920, 1080, [14, 42, 74], [18, 12, 48], [34, 211, 238]);
  const bgBBuf = generateGradientPng(1920, 1080, [68, 18, 52], [28, 12, 34], [244, 114, 182]);
  const bgAName = `bg-${crypto.createHash('sha1').update(bgABuf).digest('hex').slice(0, 12)}.png`;
  const bgBName = `bg-${crypto.createHash('sha1').update(bgBBuf).digest('hex').slice(0, 12)}.png`;
  fs.writeFileSync(path.join(defaultBgDir, bgAName), bgABuf);

  const rogueDir = path.join(tempPortableDir, 'rogue-standalone');
  fs.mkdirSync(rogueDir, { recursive: true });
  const app = await electron.launch({
    executablePath: PACKAGED_EXE,
    cwd: tempPortableDir,
    args: ['--js-flags=--expose-gc'],
    env: {
      ...process.env,
      SPOTIBAI_PORTABLE_DIR: tempPortableDir,
      DB_PATH: path.join(rogueDir, 'kaijin.db'),
      BRIDGE_PORT: '0',
      SPOTIBAI_CACHE_DIR: path.join(rogueDir, 'media-cache'),
    },
  });

  const results: ScenarioResult[] = [];
  let gpuStatus: GpuFeatureReport = {
    featureStatus: {},
    softwareFallbackDetected: false,
    gpuInfoSnippet: '',
  };

  try {
    const page = await waitForMainPage(app);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1500);

    // First Diagnostic Gate: inspect chrome://gpu / getGPUFeatureStatus
    gpuStatus = await inspectGpuStatus(app);
    console.log('\n[GPU Gate] compositing=%s rasterization=%s webgl=%s fallback=%s',
      gpuStatus.featureStatus.gpu_compositing,
      gpuStatus.featureStatus.rasterization,
      gpuStatus.featureStatus.webgl,
      gpuStatus.softwareFallbackDetected,
    );

    const { profileBId } = await seedViaApi(page, musicDir, bgAName, bgBName);
    // Write Profile B background file into its portable profile directory
    const profileBBgDir = path.join(dataDir, 'profiles', profileBId, 'backgrounds');
    fs.mkdirSync(profileBBgDir, { recursive: true });
    fs.writeFileSync(path.join(profileBBgDir, bgBName), bgBBuf);
    // Reload renderer so both custom backgrounds + 250 tracks hydrate cleanly
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    // If Profile Picker appears because 2 profiles exist, pick Default
    const defaultPickerCard = page.getByRole('button', { name: /^Default$/i }).first();
    if (await defaultPickerCard.isVisible().catch(() => false)) {
      await defaultPickerCard.click();
      await page.waitForTimeout(900);
    }
    // Wait for Home button to be visible (in case Profile Picker had monogram label)
    const homeNavVisible = await page.locator('button[aria-label="Home"]').first().isVisible().catch(() => false);
    if (!homeNavVisible) {
      const anyProfileCard = page.locator('button:has-text("Default")').first();
      if (await anyProfileCard.isVisible().catch(() => false)) {
        await anyProfileCard.click();
        await page.waitForTimeout(900);
      }
    }

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('HeapProfiler.enable');

    let proxyReqCount = 0;
    cdp.on('Network.requestWillBeSent', (evt) => {
      if (evt.request?.url?.includes('/api/audio/stream')) {
        proxyReqCount += 1;
      }
    });

    if (screenshotsBucket) {
      await captureScreenshots(app, page, screenshotsBucket);
    }

    // Ensure Home is visible and paused before Scenario 1
    await page.locator('button[aria-label="Home"]').first().click();
    await page.waitForTimeout(600);

    // Scenario 1: Visible on Home, paused, idle (default dark first half, custom blurred bg + texture second half)
    if (selected.has(1)) {
      console.log(`\n[1/9] Visible on Home, paused, idle (${durationSec}s)...`);
      await page.evaluate(async () => {
        const cur = await window.reZero.preferences.get();
        await window.reZero.preferences.set({
          theme: 'dark',
          customBackground: { ...cur.customBackground, enabled: false },
          texturePreset: 'none',
        });
      });
      await page.waitForTimeout(600);
      const half = Math.max(4, Math.floor(durationSec / 2));
      const animDefault = await countActiveAnimations(page);
      const partA = await sampleWindow(app, page, cdp, half);

      await page.evaluate(async ({ bgA }) => {
        const cur = await window.reZero.preferences.get();
        await window.reZero.preferences.set({
          theme: 'glass-dark',
          texturePreset: 'film-grain',
          blurIntensity: 16,
          customBackground: { ...cur.customBackground, enabled: true, imageFileName: bgA, blurPx: 14 },
        });
      }, { bgA: bgAName });
      await page.waitForTimeout(800);
      const animGlass = await countActiveAnimations(page);
      const partB = await sampleWindow(app, page, cdp, durationSec - half);

      const merged = summarizeScenario(
        1,
        'Visible Home, paused, idle (dark + glass/bg)',
        durationSec,
        [...partA.samples, ...partB.samples],
        partB.frameHealth,
        {
          defaultCpuAvg: round(mean(partA.samples.map((s) => s.totalCpuPct)), 2),
          defaultGpuAvg: round(mean(partA.samples.map((s) => s.gpuTotalPct)), 2),
          glassBgCpuAvg: round(mean(partB.samples.map((s) => s.totalCpuPct)), 2),
          glassBgGpuAvg: round(mean(partB.samples.map((s) => s.gpuTotalPct)), 2),
          infAnimsDefault: animDefault.infinite,
          infAnimsGlass: animGlass.infinite,
          animSamples: animGlass.samples.slice(0, 4),
        },
      );
      results.push(merged);
      console.log(`  => CPU ${merged.cpuAvgPct}% (p95 ${merged.cpuP95Pct}%) | GPU ${merged.gpuAvgPct}% | infAnims=${animGlass.infinite} ${JSON.stringify(animGlass.samples.slice(0, 3))}`);
    }

    // Scenario 2: Minimized, paused
    if (selected.has(2)) {
      console.log(`\n[2/9] Minimized / hidden, paused (${durationSec}s)...`);
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.getBounds().width >= 900);
        w?.minimize();
      });
      await page.waitForTimeout(1000);
      const r2 = await sampleWindow(app, page, cdp, durationSec, { measureRaf: false });
      const res2 = summarizeScenario(2, 'Minimized, paused', durationSec, r2.samples, r2.frameHealth);
      results.push(res2);
      console.log(`  => CPU ${res2.cpuAvgPct}% (p95 ${res2.cpuP95Pct}%) | GPU ${res2.gpuAvgPct}%`);
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.getBounds().width >= 900);
        w?.restore();
        w?.show();
        w?.focus();
      });
      await page.waitForTimeout(600);
    }

    // Start local audio playback for Scenarios 3-6 & 9
    const needPlayback = [3, 4, 5, 6, 9].some((n) => selected.has(n));
    let playbackStarted = false;
    if (needPlayback) {
      playbackStarted = await startLocalTrackPlayback(page);
      console.log(`\n[audio] Local WAV playback started: ${playbackStarted}`);
    }

    // Scenario 3: Playing, visible on Home (water wave + custom blurred bg + texture)
    if (selected.has(3)) {
      console.log(`\n[3/9] Playing, visible on Home (wave + custom bg + texture, ${durationSec}s)...`);
      playbackStarted = await ensureLocalPlaybackActive(page);
      await page.waitForTimeout(600);
      const anims = await countActiveAnimations(page);
      const r3 = await sampleWindow(app, page, cdp, durationSec);
      const res3 = summarizeScenario(
        3,
        'Playing, visible (wave + custom bg)',
        durationSec,
        r3.samples,
        r3.frameHealth,
        { playbackStarted, infAnims: anims.infinite },
      );
      results.push(res3);
      console.log(`  => CPU ${res3.cpuAvgPct}% (p95 ${res3.cpuP95Pct}%) | GPU ${res3.gpuAvgPct}% | FPS ${res3.frameHealth.fps}`);
    }

    // Scenario 4: Playing, minimized
    if (selected.has(4)) {
      console.log(`\n[4/9] Playing, minimized (${durationSec}s)...`);
      playbackStarted = await ensureLocalPlaybackActive(page);
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.getBounds().width >= 900);
        w?.minimize();
      });
      await page.waitForTimeout(1000);
      const r4 = await sampleWindow(app, page, cdp, durationSec, { measureRaf: false });
      const res4 = summarizeScenario(4, 'Playing, minimized', durationSec, r4.samples, r4.frameHealth, { playbackStarted });
      results.push(res4);
      console.log(`  => CPU ${res4.cpuAvgPct}% (p95 ${res4.cpuP95Pct}%) | GPU ${res4.gpuAvgPct}%`);
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.getBounds().width >= 900);
        w?.restore();
        w?.show();
        w?.focus();
      });
      await page.waitForTimeout(600);
    }

    // Scenario 5: Mini Player only (main window hidden)
    if (selected.has(5)) {
      console.log(`\n[5/9] Playing, Mini Player only (${durationSec}s)...`);
      playbackStarted = await ensureLocalPlaybackActive(page);
      await page.evaluate(async () => {
        await window.reZero.windowControls.setMiniMode(true);
      });
      await page.waitForTimeout(1000);
      const r5 = await sampleWindow(app, page, cdp, durationSec, { measureRaf: false });
      const res5 = summarizeScenario(5, 'Playing, Mini Player only', durationSec, r5.samples, r5.frameHealth, { playbackStarted });
      results.push(res5);
      console.log(`  => CPU ${res5.cpuAvgPct}% (p95 ${res5.cpuP95Pct}%) | GPU ${res5.gpuAvgPct}%`);
      await page.evaluate(async () => {
        await window.reZero.windowControls.setMiniMode(false);
      });
      await page.waitForTimeout(700);
    }

    // Scenario 6: Seeking / scrubbing (20 drags, 30 random clicks, 10s held arrow keys)
    if (selected.has(6)) {
      console.log(`\n[6/9] Seeking / scrubbing (20 drags, 30 clicks, 10s arrow keys)...`);
      playbackStarted = await ensureLocalPlaybackActive(page);
      const dock = page.locator('footer > div').first();
      const box = await dock.boundingBox();
      const startMetrics = await getCdpMetricsMap(cdp);
      await installPerfProbe(page);
      await app.evaluate(({ app: electronApp }) => electronApp.getAppMetrics());
      const reqsBeforeDrags = proxyReqCount;
      const samples6: SamplePoint[] = [];
      const seekLatencies: number[] = [];

      if (box) {
        const y = box.y + 12; // top progress strip avoids transport buttons
        const minX = box.x + 28;
        const maxX = box.x + Math.min(260, box.width * 0.25);

        // 20 drags
        for (let d = 0; d < 20; d += 1) {
          await page.mouse.move(minX + ((maxX - minX) * (d % 5)) / 5, y);
          await page.mouse.down();
          for (let step = 1; step <= 6; step += 1) {
            await page.mouse.move(minX + ((maxX - minX) * step) / 6, y);
            await new Promise((r) => setTimeout(r, 16));
          }
          const t0 = performance.now();
          await page.mouse.up();
          await new Promise((r) => setTimeout(r, 30));
          seekLatencies.push(performance.now() - t0);
          if (d % 4 === 0) samples6.push(await sampleOnce(app));
        }

        const dragReqsPerDrag = round((proxyReqCount - reqsBeforeDrags) / 20, 2);

        // 30 random clicks
        for (let c = 0; c < 30; c += 1) {
          const rx = minX + Math.random() * (maxX - minX);
          const t0 = performance.now();
          await page.mouse.click(rx, y);
          await new Promise((r) => setTimeout(r, 40));
          seekLatencies.push(performance.now() - t0);
          if (c % 6 === 0) samples6.push(await sampleOnce(app));
        }

        // 10s held arrow keys (repeat presses)
        const arrowStart = Date.now();
        while (Date.now() - arrowStart < 10_000) {
          await page.keyboard.down('ArrowRight');
          await new Promise((r) => setTimeout(r, 180));
          await page.keyboard.up('ArrowRight');
          if ((Date.now() - arrowStart) % 2000 < 220) {
            samples6.push(await sampleOnce(app));
          }
        }

        const fh6 = await stopAndReadPerfProbe(page, cdp, startMetrics, 16);
        const totalProxyReqs = proxyReqCount - reqsBeforeDrags;
        const res6 = summarizeScenario(6, 'Seeking / scrubbing', 16, samples6, fh6, {
          playbackStarted,
          proxyReqsTotal: totalProxyReqs,
          proxyReqsPerDrag: dragReqsPerDrag,
          seekLatencyP50Ms: round(percentile(seekLatencies, 50), 1),
        });
        results.push(res6);
        console.log(`  => CPU ${res6.cpuAvgPct}% (pk ${res6.cpuMaxPct}%) | proxyReqs=${totalProxyReqs} (${dragReqsPerDrag}/drag) | FPS ${fh6.fps}`);
      }
    }

    // Scenario 7: Rapid navigation + 10 profile switches with different custom backgrounds
    if (selected.has(7)) {
      console.log(`\n[7/9] Transitions & 10 profile switches with custom backgrounds...`);
      await cdp.send('HeapProfiler.collectGarbage');
      await page.waitForTimeout(200);
      const startSample = await sampleOnce(app);
      const startHeap = await page.evaluate(
        () => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0,
      );
      const startMetrics = await getCdpMetricsMap(cdp);
      await installPerfProbe(page);
      const samples7: SamplePoint[] = [];

      const navViews = ['Home', 'Library', 'Search', 'Settings'];
      for (let i = 0; i < 12; i += 1) {
        const labelBtn = page.locator(`button[aria-label="${navViews[i % navViews.length]}"]`).first();
        if (await labelBtn.isVisible().catch(() => false)) {
          await labelBtn.click({ force: true });
        }
        await new Promise((r) => setTimeout(r, 180));
      }

      for (let sw = 0; sw < 10; sw += 1) {
        const target = sw % 2 === 0 ? profileBId : 'default';
        await page.evaluate(async (id: string) => {
          await window.reZero.profiles.switch(id);
        }, target);
        await new Promise((r) => setTimeout(r, 260));
        if (sw % 2 === 0) samples7.push(await sampleOnce(app));
      }
      await page.waitForTimeout(900);
      const fh7 = await stopAndReadPerfProbe(page, cdp, startMetrics, 6);
      await cdp.send('HeapProfiler.collectGarbage');
      await page.waitForTimeout(200);
      const endSample = await sampleOnce(app);
      const endHeap = await page.evaluate(
        () => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0,
      );

      const res7 = summarizeScenario(7, 'Transitions & 10 profile switches', 6, samples7, fh7, {
        heapDeltaMb: round((endHeap - startHeap) / 1024 ** 2, 2),
        vramDeltaMb: round(endSample.gpuDedicatedMb - startSample.gpuDedicatedMb, 2),
        pwsDeltaMb: round(endSample.totalPrivateWsMb - startSample.totalPrivateWsMb, 2),
      });
      results.push(res7);
      console.log(`  => CPU ${res7.cpuAvgPct}% | maxLongTask=${fh7.maxLongTaskMs}ms | heapΔ=${res7.extra.heapDeltaMb}MB | vramΔ=${res7.extra.vramDeltaMb}MB`);
    }

    // Scenario 8: 250-track list scroll & Quick Jump typing
    if (selected.has(8)) {
      console.log(`\n[8/9] 250-track playlist scroll & Quick Jump typing...`);
      await page.locator('button[aria-label="Library"]').first().click();
      await page.waitForTimeout(500);
      const plBtn = page.getByRole('button', { name: /Perf 250 List/i }).first();
      if (await plBtn.isVisible().catch(() => false)) {
        await plBtn.click();
        await page.waitForTimeout(600);
      }
      const domRowsMounted = await page.evaluate(
        () => document.querySelectorAll('main [aria-label="Add to playlist"]').length,
      );
      const startMetrics = await getCdpMetricsMap(cdp);
      await installPerfProbe(page);
      const samples8: SamplePoint[] = [];

      const scrollEl = page.locator('main .rz-scroll').last();
      const sBox = await scrollEl.boundingBox();
      if (sBox) {
        await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2);
        for (let k = 0; k < 20; k += 1) {
          await page.mouse.wheel(0, 420);
          await new Promise((r) => setTimeout(r, 60));
        }
        samples8.push(await sampleOnce(app));
        for (let k = 0; k < 20; k += 1) {
          await page.mouse.wheel(0, -420);
          await new Promise((r) => setTimeout(r, 60));
        }
      }

      // Open Quick Jump (Ctrl+K) & type
      await page.keyboard.press('Control+k');
      await page.waitForTimeout(300);
      await page.keyboard.type('Perf Track 1', { delay: 65 });
      await page.waitForTimeout(500);
      samples8.push(await sampleOnce(app));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);

      const fh8 = await stopAndReadPerfProbe(page, cdp, startMetrics, 4);
      const res8 = summarizeScenario(8, '250-track scroll & Quick Jump', 4, samples8, fh8, {
        domRowsMounted,
      });
      results.push(res8);
      console.log(`  => FPS ${fh8.fps} | long50=${fh8.longTasks50} | domRowsMounted=${domRowsMounted}`);
    }

    // Scenario 9: Playing while unfocused / occluded behind a topmost opaque borderless window (Gaming sim)
    if (selected.has(9)) {
      console.log(`\n[9/9] Playing while unfocused / occluded (Gaming sim, ${durationSec}s)...`);
      playbackStarted = await ensureLocalPlaybackActive(page);
      await page.locator('button[aria-label="Home"]').first().click();
      await page.waitForTimeout(400);
      playbackStarted = await ensureLocalPlaybackActive(page);
      const occluder = spawnOccludingWindow();
      await page.waitForTimeout(1500);
      const anims9 = await countActiveAnimations(page);
      const r9 = await sampleWindow(app, page, cdp, durationSec, { measureRaf: false });
      try {
        occluder?.kill();
      } catch {
        // Ignore
      }
      const res9 = summarizeScenario(
        9,
        'Playing unfocused / occluded (Gaming sim)',
        durationSec,
        r9.samples,
        r9.frameHealth,
        { playbackStarted, infAnimsRunning: anims9.infinite },
      );
      results.push(res9);
      console.log(`  => CPU ${res9.cpuAvgPct}% (p95 ${res9.cpuP95Pct}%) | GPU ${res9.gpuAvgPct}% | infAnims=${anims9.infinite}`);
    }

    await cdp.detach().catch(() => undefined);
  } finally {
    await app.close().catch(() => undefined);
    try {
      fs.rmSync(tempPortableDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle release delay
    }
  }

  const report: PerfBenchReport = {
    label,
    timestamp: new Date().toISOString(),
    executablePath: PACKAGED_EXE,
    durationPerScenarioSec: durationSec,
    hardware,
    gpuStatus,
    scenarios: results,
  };

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  const jsonPath = path.join(DOCS_DIR, `perf-bench-${label}.json`);
  const mdPath = path.join(DOCS_DIR, `perf-bench-${label}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, buildMarkdown(report), 'utf8');
  console.log(`\n[perf-bench] Report written -> ${mdPath}`);
}

main().catch((err) => {
  console.error('[perf-bench] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_OUT_DIR = path.join(REPO_ROOT, 'dist');

function runCmd(cmd: string, args: string[], cwd = REPO_ROOT, env = process.env): void {
  const res =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
          cwd,
          env,
          stdio: 'inherit',
        })
      : spawnSync(cmd, args, { cwd, env, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}): exit ${res.status ?? 1}`);
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findNsisInstaller(version: string): string | null {
  const nsisDirs = [
    path.join(REPO_ROOT, 'target', 'release', 'bundle', 'nsis'),
    path.join(REPO_ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis'),
  ];
  for (const dir of nsisDirs) {
    const exact = path.join(dir, `Spotibai_${version}_x64-setup.exe`);
    if (fs.existsSync(exact)) return exact;
  }
  for (const dir of nsisDirs) {
    if (!fs.existsSync(dir)) continue;
    const match = fs
      .readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('-setup.exe'))
      .sort()[0];
    if (match) return path.join(dir, match);
  }
  return null;
}

function findReleaseExecutable(): string | null {
  const candidates = [
    path.join(REPO_ROOT, 'target', 'release', 'spotibai.exe'),
    path.join(REPO_ROOT, 'src-tauri', 'target', 'release', 'spotibai.exe'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function main(): void {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    version: string;
  };
  const version = pkg.version;

  console.log(`\n=== Spotibai v${version} Windows Release Build (Tauri v2 NSIS + Portable) ===\n`);

  // 1. Build shared types and React renderer
  runCmd(npmBin, ['run', 'build:shared']);
  runCmd(npmBin, ['run', 'build:renderer']);

  // 2. Build Tauri v2 + native Rust release binary and NSIS installer
  runCmd(npxBin, [
    'tauri',
    'build',
    '--config',
    'src-tauri/tauri.conf.json',
    '--bundles',
    'nsis',
  ]);

  // 3. Stage clean dist/ output
  fs.rmSync(DIST_OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_OUT_DIR, { recursive: true });

  const nsisSrc = findNsisInstaller(version);
  if (!nsisSrc) {
    throw new Error(`NSIS installer (*-setup.exe) not found under target/release/bundle/nsis.`);
  }
  const exeSrc = findReleaseExecutable();
  if (!exeSrc) {
    throw new Error(`Release executable spotibai.exe not found under target/release.`);
  }

  const nsisOutName = `Spotibai-${version}-x64.exe`;
  const portableOutName = `Spotibai-Portable-${version}.exe`;
  fs.copyFileSync(nsisSrc, path.join(DIST_OUT_DIR, nsisOutName));
  fs.copyFileSync(exeSrc, path.join(DIST_OUT_DIR, portableOutName));

  // 4. Write SHA256SUMS.txt in sorted filename order
  const exes = [nsisOutName, portableOutName].sort();
  const lines = exes.map((name) => {
    const full = path.join(DIST_OUT_DIR, name);
    return `${sha256File(full)}  ${name}`;
  });
  const sumsPath = path.join(DIST_OUT_DIR, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');

  console.log(`\n[dist] Wrote ${sumsPath}:`);
  for (const name of exes) {
    const full = path.join(DIST_OUT_DIR, name);
    const sizeMb = (fs.statSync(full).size / (1024 * 1024)).toFixed(2);
    const sumLine = lines.find((line) => line.endsWith(`  ${name}`)) ?? name;
    console.log(`  ${sumLine} (${sizeMb} MB)`);
  }

  console.log('\n[dist] Windows release build complete.\n');
}

main();

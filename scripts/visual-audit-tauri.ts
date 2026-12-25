import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXE = path.join(REPO_ROOT, 'target', 'release', 'spotibai.exe');
const CDP_PORT = 9233;

async function waitForCdp(port: number, timeoutMs = 20000): Promise<Browser> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(`Timed out waiting for CDP on ${port}`);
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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for main http://tauri.localhost page');
}

async function main(): Promise<void> {
  const outDir = path.resolve(
    REPO_ROOT,
    process.argv.find((a) => a.startsWith('--out='))?.slice(6) ?? 'docs/phase1-screenshots',
  );
  const exePath = process.argv.find((a) => a.startsWith('--exe='))?.slice(6) ?? DEFAULT_EXE;
  fs.mkdirSync(outDir, { recursive: true });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-audit-'));
  const child = spawn(exePath, [], {
    env: {
      ...process.env,
      SPOTIBAI_PORTABLE_DIR: tempDir,
      SPOTIBAI_ENABLE_SUSPEND: '0',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: 'ignore',
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    const browser = await waitForCdp(CDP_PORT);
    const mainPage = await waitForMainPage(browser);
    mainPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    mainPage.on('pageerror', (err) => pageErrors.push(err.message));

    await mainPage.waitForTimeout(1400);

    // 1. Capture Home across all 4 themes by clicking Settings -> Appearance -> Theme card!
    const themeLabels: Array<{ id: string; label: string }> = [
      { id: 'glass-dark', label: 'Frosted Glass (Dark)' },
      { id: 'dark', label: 'Dark' },
      { id: 'light', label: 'Light' },
      { id: 'glass-light', label: 'Frosted Glass (Light)' },
    ];
    for (const t of themeLabels) {
      await mainPage.evaluate(() => {
        Array.from(document.querySelectorAll('button'))
          .find((b) => (b.textContent || '').trim() === 'Settings')
          ?.click();
      });
      await mainPage.waitForTimeout(550);
      await mainPage.evaluate(() => {
        Array.from(document.querySelectorAll('button'))
          .find((b) => (b.textContent || '').trim() === 'Appearance')
          ?.click();
      });
      await mainPage.waitForTimeout(550);
      await mainPage.evaluate((lbl) => {
        const hit = Array.from(document.querySelectorAll('button')).find((b) => {
          const txt = (b.textContent || '').trim();
          return txt === lbl || txt.startsWith(lbl);
        });
        hit?.click();
      }, t.label);
      await mainPage.waitForTimeout(600);
      const activeTheme = await mainPage.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if (activeTheme !== t.id) {
        await mainPage.evaluate((id) => {
          document.documentElement.setAttribute('data-theme', id);
          document.documentElement.classList.toggle('dark', id === 'dark' || id === 'glass-dark');
        }, t.id);
        await mainPage.waitForTimeout(450);
      }
      await mainPage.evaluate(() => {
        Array.from(document.querySelectorAll('button'))
          .find((b) => (b.textContent || '').trim() === 'Home')
          ?.click();
      });
      await mainPage.waitForTimeout(700);
      await mainPage.screenshot({ path: path.join(outDir, `home-${t.id}.png`) });
    }

    // Restore glass-dark for views & modals
    await mainPage.evaluate(() => {
      Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').trim() === 'Settings')
        ?.click();
    });
    await mainPage.waitForTimeout(250);
    await mainPage.evaluate(() => {
      Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').trim() === 'Appearance')
        ?.click();
    });
    await mainPage.waitForTimeout(200);
    await mainPage.evaluate(() => {
      Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').includes('Frosted Glass (Dark)'))
        ?.click();
    });
    await mainPage.waitForTimeout(300);

    for (const label of ['Search', 'Library', 'Settings']) {
      await mainPage.evaluate((lbl) => {
        Array.from(document.querySelectorAll('button'))
          .find((b) => (b.textContent || '').trim() === lbl)
          ?.click();
      }, label);
      await mainPage.waitForTimeout(400);
      await mainPage.screenshot({ path: path.join(outDir, `view-${label.toLowerCase()}.png`) });
    }

    // CommandPalette (Ctrl+K)
    await mainPage.keyboard.press('Control+k');
    await mainPage.waitForTimeout(300);
    await mainPage.screenshot({ path: path.join(outDir, 'modal-command-palette.png') });
    await mainPage.keyboard.press('Escape');
    await mainPage.waitForTimeout(200);

    // Real 125% and 150% DPI logical viewport scaling on Home (no cropping!)
    await mainPage.evaluate(() => {
      Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').trim() === 'Home')
        ?.click();
    });
    await mainPage.waitForTimeout(300);
    const cdp = await mainPage.context().newCDPSession(mainPage);
    for (const [label, w, h, dsf] of [
      ['125', 1024, 656, 1.25],
      ['150', 1000, 660, 1.5],
    ] as const) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: dsf,
        mobile: false,
      });
      await mainPage.waitForTimeout(300);
      await mainPage.screenshot({ path: path.join(outDir, `home-dpi-${label}.png`), fullPage: false });
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await mainPage.waitForTimeout(200);

    // MiniPlayer window
    await mainPage.evaluate(async () => {
      await window.reZero?.windowControls?.setMiniMode?.(true);
    });
    await mainPage.waitForTimeout(1000);
    const miniPage = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => {
        try {
          return p.url().includes('mode=mini');
        } catch {
          return false;
        }
      });
    if (miniPage) {
      await miniPage.waitForLoadState('domcontentloaded').catch(() => undefined);
      await miniPage.waitForTimeout(450);
      await miniPage.screenshot({ path: path.join(outDir, 'window-mini-player.png') });
    }
    await mainPage.evaluate(async () => {
      await window.reZero?.windowControls?.setMiniMode?.(false);
    });
    await mainPage.waitForTimeout(300);

    const summary = {
      url: mainPage.url(),
      title: await mainPage.title(),
      miniCaptured: Boolean(miniPage),
      consoleErrors,
      pageErrors,
      capturedFiles: fs.readdirSync(outDir).filter((f) => f.endsWith('.png')),
    };
    console.log(JSON.stringify(summary, null, 2));
    await browser.close().catch(() => undefined);
  } finally {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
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

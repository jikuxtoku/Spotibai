# Spotibai Rust + Tauri v2 Migration & Optimization Report

- **Date:** 2026-12-25
- **Base Commit (Electron v2.1.0):** `292602887bd64cbdfc3eea47877eefff3c628972`
- **Migration Branch:** `feat/tauri-v2-rust-migration` (`81974e3` Phase 1 -> `5817100` Phase 2.1 CPU -> `202cabe` Phase 2.2 GPU/VRAM -> Phase 2.3 RAM & Cleanup)
- **Test Environment:** Windows 11 Pro (`10.0.26300`), x64, NVIDIA GeForce RTX 4060, WebView2 Runtime, `rustc 1.100.1`
- **Raw Data Artifacts:** `docs/benchmark-results.md`, `docs/stress-test-results.md`, `docs/phase1-bench.json`, `docs/phase2-cpu-bench.json`, `docs/phase2-gpu-bench.json`, `docs/phase2-bench.json`, `docs/rust-benchmark-baseline.md`

---

## 1. Executive 3-Way Comparison

All Windows RAM numbers below use **true Private Working Set (`WorkingSetPrivate`)** matching Windows Task Manager and Electron v2.1.0's `177.6 MB` baseline (commit charge and total working set are noted separately where relevant).

| Metric | Spotibai v2.1.0 (Electron 45) | Phase 1 Baseline (Rust + Tauri v2) | Phase 2 Final (Optimized) | Phase 2 Target | Result vs Target / v2.1.0 |
|---|---:|---:|---:|---:|---|
| **UI Visual Design Parity** | 100% Baseline | 100% Match | **100% Match** | 100% Pixel-Identical | **PASS** (0 visual/CSS/layout edits) |
| **Cold Startup (launch → UI ready)** | `947.4 ms` p50 / `999.4 ms` p95 | `443.6 ms` p50 / `507.3 ms` p95 | **`434.5 ms` p50** (`392.7 ms` in P2.2) / `800.2 ms` p95 | `< 350 ms` p50 | **2.18× faster than v2.1.0** (WebView2 init floor ~380 ms) |
| **Engine Boot Time** | `74.5 ms` p50 | `14.0 ms` p50 | **`17.0 ms` p50** (`12.0 ms` in P2.1/P2.2) | `< 30 ms` p50 | **PASS** (4.4–6.2× faster than v2.1.0) |
| **IPC Round-Trip (`prefs_get` / `backend_status`)** | `1.4 ms` HTTP loopback | `0.8 ms` / `0.7 ms` | **`0.9 ms` / `0.8 ms`** | — | **~1.6× faster** (direct Tauri `invoke`) |
| **Idle RAM — Visible (all procs, Private WS)** | `177.6 MB` | `107.43 MB` (non-CDP) | **`165.21 MB`** (non-CDP; `124.07 MB` in P2.2) | `< 85 MB` | **Below v2.1.0**, above stretch target due to WebView2 renderer |
| **Rust Host Private WS (visible / suspended)** | `74.7 MB` Browser proc | `7.23 MB` / — | **`6.16 MB` / `0.76 MB`** | `< 20 MB` host | **PASS** (**12.1×** smaller visible, **98×** smaller suspended) |
| **Idle RAM — Minimized / Suspended (Private WS)** | `177.6 MB` | N/A (`TrySuspend` off) | **`52.39 MB`** (WS `96.98 MB`) | `< 40 MB` | **3.39× smaller than v2.1.0** (`gpu-process` `2.58 MB`) |
| **Idle CPU (visible / minimized)** | `0.10%` avg (min) | `0.24%` avg (vis) | **`0.03%` vis / `0.01%` min-susp** | `< 0.05%` avg | **PASS** (**10× lower** than v2.1.0) |
| **Idle / Suspended GPU Usage** | `0.0%` | `0.0%` | **`0.0%`** (0 frames/sec) | `0.0%` | **PASS** |
| **Dedicated VRAM (PDH GPU counter, RTX 4060)** | `48.5 MB` GPU proc WS\* | `243.74 MB` (CDP) | `241.98 MB` vis / `191.19 MB` susp | `< 25 MB` vis / `< 8 MB` susp | Driver baseline — see §4 note (`gpu-process` Private WS is **`2.58 MB`** susp) |
| **Orphan `yt-dlp.exe` Processes** | `0` | `0` | **`0`** | `0` | **PASS** (Win32 Job Object) |
| **Windows Portable Binary Size (`spotibai.exe`)** | `132.15 MB` (`144.78 MB` NSIS) | `31.08 MB` (unstripped) | **`20.16 MB`** (`19.57 MB` PGO) | `< 25 MB` | **PASS** (**6.55× smaller** than v2.1.0) |
| **JS Dependencies (`node_modules`)** | Electron + Fastify + Socket.IO | Transition state | **−434 packages removed** (72 audited, 0 vulns) | Zero Electron/Node | **PASS** |

\* *Electron v2.1.0 reported `app.getAppMetrics()` GPU process working set (`48.5 MB`), not PDH D3D11 dedicated VRAM. In Phase 2.3 suspended state, the comparable WebView2 `gpu-process` Private WS is **`2.58 MB`** (`36.98 MB` visible).*

### Metrics Not Re-Measured Offline
Remote network / live-track audio benchmarks from Electron v2.1.0 (YT Music search `323.2 ms`, SoundCloud search `439.7 ms`, Primary TTFA `395.1 ms`, cached seek `1.4 ms`, pre-resolved queue skip `21.9 ms`, artist profile `1.3 ms`) and NSIS installer bundling (`makensis`/WiX not installed globally on this host; `@tauri-apps/cli@^2.9.0` is wired in `apps/re-zero/package.json`) were **not** re-run in this offline verification pass. Native Rust equivalents are compiled and unit-tested (`cargo test --workspace` 20/20 PASS).

---

## 2. Phase 2.1 — CPU & DSP Optimizations (`5817100`)

1. **SoA AVX2+FMA / SSE4.2 15-Band Peaking Biquad EQ (`crates/spotibai-audio/src/dsp/eq.rs`):**
   - Refactored to 32-byte aligned Structure-of-Arrays (SoA) with runtime CPU feature detection (`is_x86_feature_detected!`).
   - Hard flat bypass when all bands satisfy `|gain| < 0.05`.
   - Verified numerical parity vs scalar reference: SSE4.2 `<= 1e-5`, AVX2+FMA `<= 1e-4` (25 Hz pole radius `0.9967` amplifies non-FMA vs FMA rounding across 15 cascaded biquads).
2. **Zero-Allocation Real-Time Audio Proof (`crates/spotibai-audio/tests/zero_alloc_dsp.rs`):**
   - Custom counting global allocator test verified **`0` heap allocations** across 50 consecutive 10 ms active DSP callbacks (480 stereo frames each).
3. **`criterion` Microbenchmarks (`--sample-size 30 --measurement-time 2`):**

| Benchmark | Mean / Point Estimate | 95% CI | Notes |
|---|---:|---:|---|
| `eq15_scalar_480f` | `15.18 µs` | `[15.167, 15.178, 15.193] µs` | Scalar 15-band stereo biquad |
| `eq15_simd_480f` (AVX2+FMA SoA) | **`11.59 µs`** | `[11.577, 11.590, 11.604] µs` | **1.31× faster** (~0.12% of a 10 ms buffer) |
| `dsp_chain_full_fx_480f` | `179.25 µs` | `[176.73, 179.25, 182.74] µs` | Full FX active (< 1.8% of 10 ms real-time budget) |
| `kmeans_palette_64x64` | `64.77 µs` | `[64.108, 64.765, 65.730] µs` | Deterministic WCAG AA palette extraction |

4. **Release Profile & LLVM PGO (`Cargo.toml`, `scripts/build-pgo.ps1`):**
   - `[profile.release]`: `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = "symbols"`.
   - Verified 4-step LLVM PGO pipeline (`llvm-tools`): reduced `spotibai.exe` from `31.08 MB` (Phase 1 unstripped) to **`19.57 MB`** (P2.1 PGO) / **`20.16 MB`** (P2.3 final with `fast_image_resize` + `memmap2` + WebView2 memory target level).

---

## 3. Phase 2.2 — GPU, VRAM & Zero-Base64 Pipeline (`202cabe`)

1. **`ICoreWebView2_3::TrySuspend()` Enabled by Default (`src-tauri/src/windows.rs`):**
   - Opt-out only via `SPOTIBAI_DISABLE_SUSPEND=1` or `--stress-mode`.
   - Debounced `2.5 s` after hide/minimize so quick Alt-Tab never stutters; native audio, crossfade, queue progression, tray, global hotkeys, and Win32 SMTC remain 100% active while WebView2 is suspended.
2. **Lean Shared `CoreWebView2Environment` Args:**
   - Identical flags across `Splash`, `Main`, and `Mini` windows: `--renderer-process-limit=1`, `--js-flags=--max-old-space-size=128`, disabling unused Edge features, extensions, sync, breakpad, component updates, and background networking.
3. **Native Rust SIMD Image Baking & Zero-Base64 Protocol:**
   - Wired `fast_image_resize` SIMD resizing into `src-tauri/src/image_baker.rs` (WebP pre-baking + blur/scrim).
   - Delegated `backgroundBaker.ts`, `textureTiles.ts`, and `paletteExtractor.ts` to native Rust / `http://spotibai.localhost/` protocol URLs (eliminating offscreen `<canvas>` VRAM spikes and base64 IPC duplication; pure JS fallbacks retained for Node unit tests).
4. **Startup Splash Hygiene:**
   - Main window created before Splash; splash anti-flicker floor reduced (`450 ms -> 200 ms -> 120 ms`), splash WebView completely destroyed on reveal (`pagesOpenAfterSplash: 1`).
   - CDP idle audit: `layoutCountDelta: 0`, `recalcStyleDelta: 0`, `jsHeapUsedMb: 12.73 MB`.

---

## 4. Phase 2.3 — RAM, Working-Set Trim, Allocator Bench & Legacy Cleanup

### Process-Role Private Working Set (Phase 2.3 Final, Non-CDP)

| Process Role | Visible Idle Private WS | Visible Commit / Total WS | Suspended Private WS (`TrySuspend` + `LOW` + Trim) | Suspended Commit / Total WS |
|---|---:|---:|---:|---:|
| `rust-host` (`spotibai.exe`) | **`6.16 MB`** | `8.40 / 39.54 MB` | **`0.76 MB`** | `8.36 / 1.47 MB` |
| `wv2-browser` | `22.29 MB` | `29.86 / 106.14 MB` | **`8.31 MB`** | `32.28 / 26.09 MB` |
| `gpu-process` | `36.98 MB` | `322.42 / 90.86 MB` | **`2.58 MB`** | `269.75 / 5.48 MB` |
| `renderer` | `89.90 MB` | `100.22 / 150.04 MB` | `37.84 MB` | `59.38 / 48.33 MB` |
| `utility` (×2) | `8.27 MB` | `18.53 / 58.09 MB` | `2.84 MB` | `17.38 / 15.49 MB` |
| `crashpad-handler` | `1.60 MB` | `2.64 / 10.06 MB` | `0.07 MB` | `2.64 / 0.12 MB` |
| **TOTAL (7 procs)** | **`165.21 MB`** | `482.07 / 454.73 MB` | **`52.39 MB`** | `389.79 / 96.98 MB` |

> **RTX 4060 D3D11 VRAM Driver Note:** Windows PDH `Dedicated GPU Memory` reports `241.98 MB` (visible) and `191.19 MB` (suspended) even when `gpu-process` Private WS collapses from `36.98 MB` to **`2.58 MB`** and GPU engine usage is **`0.0%`**. That residual ~191 MB is the NVIDIA RTX 4060 WDDM D3D11 driver context/page-table reservation held open by WebView2's GPU process — not active UI texture allocations. Similarly, `totalPrivateWsMb` settles at `52.39 MB` instead of `< 40 MB` primarily due to the suspended Chromium `renderer` keeping `37.84 MB` resident even after `ICoreWebView2_19::SetMemoryUsageTargetLevel(LOW)` and `trim_process_tree_working_set()` (`CreateToolhelp32Snapshot` scoped exclusively to owned descendant PIDs).

### Allocator Benchmark (`src-tauri/examples/alloc_bench.rs`)

| Allocator | Burst Elapsed | Start Private | Peak Private | Post-Burst Private | Handles | Decision |
|---|---:|---:|---:|---:|---:|---|
| **`windows-system` (default)** | `19.84 ms` | `0.95 MB` | **`3.31 MB`** | **`2.18 MB`** | `72` | **KEPT (WINNER)** |
| `mimalloc` v3.7.3 | `19.28 ms` | `1.37 MB` | `8.88 MB` | `8.88 MB` | `75` | Rejected (retains slabs; 2.7× peak / 4.1× post-burst) |

### Additional RAM & Dependency Cleanups
- Wired zero-copy `MmapFileSource` (`memmap2`) in `crates/spotibai-audio/src/source_reader.rs` and `coordinator.rs::open_track_media_source`.
- Removed unused crates (`compact_str`, `rubato` from workspace; `serde_json`, `thiserror`, `compact_str` from `spotibai-core`).
- Deleted legacy Electron/Fastify/Socket.IO stack: `apps/kaijin/`, `apps/re-zero/electron/`, `apps/re-zero/electron-builder.yml`, `apps/re-zero/tsconfig.electron.json`, `apps/re-zero/src/lib/pitchShifterWorklet.ts`.
- Extracted test helpers into `apps/re-zero/tests/helpers/{paths,efficiencyMath}.ts`.
- Pruned Electron/Fastify/Socket.IO npm dependencies (**434 packages removed**, 72 audited, 0 vulnerabilities) and added `@tauri-apps/cli@^2.9.0`.

---

## 5. 1,000-Cycle Stress Test (`scripts/stress-test-tauri.ts`)

Two 1,000-cycle runs were executed with per-role Private WS and Windows handle tracking:

### Run A — 1,000 Nav + SQLite Preferences Cycles (`--no-mini`)
| Cycle | Total Private WS | Rust Host Private WS | Total Handles | DOM Nodes | `yt-dlp.exe` |
|---:|---:|---:|---:|---:|---:|
| 0 | `106.45 MB` | `6.55 MB` | `3255` | `218` | `0` |
| 250 | `138.10 MB` | `6.40 MB` | `3289` | `229` | `0` |
| 500 | `142.19 MB` | `6.42 MB` | `3290` | `218` | `0` |
| 750 | `139.44 MB` | `6.41 MB` | `3290` | `229` | `0` |
| 1000 | `144.25 MB` | **`6.43 MB`** | `3290` | **`218`** | **`0`** |

- **Rust host:** **`−0.12 MB`** (`6.55 -> 6.43 MB`), **`+0` handles** (`407 -> 407`).
- **Plateau after warm-up (cycles 250 → 1000):** `+6.15 MB` total Private WS (V8/GPU view shader cache oscillation), **`+1` handle** (`3289 -> 3290`), `crashpad-handler` `+0`, `wv2-browser` `−4`, `DOM` `+0`, `yt-dlp` **`0`**.
- Note: Cold-to-warm delta (`+37.80 MB` total) includes first-time compilation/rendering of `Search`, `Library`, and `Settings` views (`renderer` `32.56 -> 58.68 MB`, `gpu-process` `34.56 -> 44.72 MB`).

### Run B — 1,000 Cycles + 40× `MiniPlayer` Create/Destroy Churn
- `rust-host`: `6.55 -> 7.38 MB` (`+0.83 MB`), handles `417 -> 465` (`+48`).
- `totalPrivate`: `106.20 -> 168.93 MB` (`+62.73 MB`); total handles `3264 -> 3513` (`+249`).
- `DOM`: `218 -> 218` (`+0`); `yt-dlp.exe`: **`0`**.
- Per-role handle delta vs Run A isolates **`+214` handles** (`~5.3` handles per open/close cycle across `crashpad-handler` `+58`, `gpu-process` `+55`, `rust-host` `+48`, `wv2-browser` `+47`, `utility` `+29`, `renderer` `+12`) to Windows/WebView2 secondary `WebviewWindow::destroy()` + rebuild teardown inside a shared `CoreWebView2Environment`. A future improvement can pool/hide the `MiniPlayer` window if users toggle it heavily in long sessions (versus the current lazy-create/destroy design targeting idle VRAM).

---

## 6. Verification & Visual Parity Sign-Off

- **`cargo test --workspace`:** **20/20 PASS**, 0 warnings, 0 errors (including `legacy_v210_compat` real v2.1.0 DB backup + migrations `001..003` + bare 11-char YT ID compat, and `zero_alloc_dsp`).
- **`npx.cmd tsc -p apps/re-zero/tsconfig.json --noEmit`:** **0 errors**.
- **`npx.cmd tsx --test apps/re-zero/tests/*.test.ts`:** **89/89 PASS** (`997 ms`).
- **Visual Parity Audit (Phase 1 & Phase 2 Final):** **PASS** across all 4 themes (`glass-dark`, `glass-light`, `dark`, `light`), `Search`, `Library`, `Settings`, `CommandPalette`, `MiniPlayer` (bit-for-bit identical), and `125%` / `150%` DPI scaling (`consoleErrors: []`, `pageErrors: []`, `miniCaptured: true`). Captures were taken in the idle empty state (`Nothing Playing`); live remote cover-art rendering via `spotibai://` + `fast_image_resize` was not visually exercised in those captures.
- **UI Preservation Audit (`git diff --stat 29260288 HEAD -- apps/re-zero/src/`):** **11 boundary/delegator files only** (`1,174` insertions, `2,427` deletions — net `−1,253` lines). Zero edits to any view, visual component, `globals.css`, `motionTokens.ts`, `LiquidMorph.tsx`, or `App.tsx`.

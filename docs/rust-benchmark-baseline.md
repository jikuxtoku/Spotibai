# Spotibai Phase 1 Baseline — Rust + Tauri v2 (Pre-Optimization)

- **Date:** 2026-12-25
- **Commit Base:** `292602887bd64cbdfc3eea47877eefff3c628972` (branch `feat/tauri-v2-rust-migration`)
- **Platform:** Windows 11 Pro (`10.0.26300`), x64, WebView2 Runtime, `rustc 1.100.1`
- **Build Profile:** Standard release (`opt-level = 3`, `lto = false`, unstripped, `--features custom-protocol`, `TrySuspend` disabled)
- **Test Parity:**
  - `cargo test --workspace`: PASS (including `legacy_v210_compat` real v2.1.0 DB migration & backup test)
  - `npx.cmd tsc -p apps/re-zero/tsconfig.json --noEmit`: PASS (0 errors)
  - `npx.cmd tsx --test apps/re-zero/tests/*.test.ts`: **89/89 PASS** (0 failures)
  - `npm.cmd --workspace=@kaijin-re-zero/re-zero run build:renderer`: PASS (916 ms)

## Baseline Metrics vs Spotibai v2.1.0 (Electron)

| Metric | Spotibai v2.1.0 (Electron) | Phase 1 Baseline (Rust + Tauri v2) | Notes |
|---|---:|---:|---|
| **Cold Startup (launch → UI ready)** | `947.4 ms` p50 / `999.4 ms` p95 | **`443.6 ms` p50 / `507.3 ms` p95** | 2.1× faster (`[497.8, 424.0, 443.6, 433.0, 507.3] ms`) |
| **Engine Boot** | `74.5 ms` p50 | **`14.0 ms` p50** | 5.3× faster (samples: `12–15 ms`) |
| **IPC Round-Trip (`prefs_get` / `backend_status`)** | `1.4 ms` HTTP loopback | **`0.80 ms` / `0.70 ms`** | Direct Tauri `invoke` |
| **Rust Host Private WS (visible idle)** | `74.7 MB` Browser (+ `48.5` GPU, `7.4` Net) | **`8.57 MB`** | 8.7× smaller host process |
| **WebView2 Child Private WS (6 procs, CDP attached)** | `~47 MB` Tab (`177.6 MB` total) | **`434.55 MB`** | **Phase 2 target** (CDP overhead + default Edge args + no `TrySuspend`) |
| **Combined Private WS (visible idle)** | `177.6 MB` | **`443.12 MB`** | `422.87 MB` working set (CDP attached) |
| **JS Heap Used (renderer)** | — | **`10.67 MB`** | Clean Zustand/React 19 heap |
| **Idle Visible CPU (15 s avg)** | `0.1%` (minimized) | **`0.24%`** | Before `TrySuspend` |
| **Idle Visible GPU %** | `0.0%` | **`0.0%`** | Zero GPU frames while idle |
| **Dedicated / Shared VRAM (visible, CDP attached)** | `48.5 MB` GPU proc | **`243.74 MB` / `4.07 MB`** | **Phase 2.2 target** |
| **Idle Layout / Style Recalc Delta (1 s)** | — | **`0` / `0`** | Zero layout thrash |
| **Orphan `yt-dlp.exe` Processes** | `0` | **`0`** | Win32 Job Object active |
| **Windows Handles (process tree)** | — | **`3286`** | Baseline before trim |
| **Release Binary Size (`spotibai.exe`)** | `132.15 MB` portable | **`31.08 MB`** | 4.25× smaller before `lto="fat"` + `strip="symbols"` |

## Addendum: True Windows Private Working Set (`WorkingSetPrivate`) Breakdown (Non-CDP)
Earlier `PrivateMemorySize64` reported **virtual commit charge** (`443–448 MB`, dominated by NVIDIA's `344 MB` driver reservation inside `gpu-process`). Measuring true Windows **Private Working Set (`Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate`)** — matching Task Manager and Electron v2.1.0's `177.6 MB` baseline — shows Phase 1 is already **`107.43 MB`** (**39.5% below Electron**):

| Process Role | Private WS (`WorkingSetPrivate`) | Commit Charge | Total WS |
|---|---:|---:|---:|
| `rust-host` (`spotibai.exe`) | **`7.23 MB`** | `9.56 MB` | `42.69 MB` |
| `wv2-browser` | `22.35 MB` | `30.08 MB` | `105.43 MB` |
| `gpu-process` | `35.51 MB` | `344.44 MB` | `88.01 MB` |
| `renderer` | `32.29 MB` | `43.04 MB` | `86.43 MB` |
| `utility` (×2) | `8.43 MB` | `17.75 MB` | `58.75 MB` |
| `crashpad-handler` | `1.62 MB` | `2.69 MB` | `10.07 MB` |
| **TOTAL (all 7 procs)** | **`107.43 MB`** | `447.56 MB` | `391.38 MB` |

## Key Findings Driving Phase 2
1. **Rust host is extraordinarily lean (`8.57 MB` Private WS, `14 ms` boot, `0.7 ms` IPC)** — all remaining RAM and VRAM footprint lives inside WebView2 child processes (especially when CDP is attached and `TrySuspend` is disabled).
2. **Phase 2.1 (CPU):** Add zero-alloc RT render test, SoA AVX2/SSE4.2 SIMD 15-band EQ, `criterion` benches, and `lto = "fat"` + `panic = "abort"` + `strip = "symbols"` + PGO (`scripts/build-pgo.ps1`).
3. **Phase 2.2 (GPU/VRAM):** Enable `ICoreWebView2_3::TrySuspend()` by default, tighten WebView2 browser args (disable unused Edge features/extensions, cap renderer), delegate `backgroundBaker`/`paletteExtractor`/`textureTiles` to native Rust + `fast_image_resize`, and verify both **with and without CDP attached** to isolate true end-user VRAM/RAM.
4. **Phase 2.3 (RAM/Cleanup):** Benchmark `mimalloc` vs system allocator via `dhat-rs`, wire `memmap2` in `source_reader.rs`, test `trim_current_working_set()` on `TrySuspend()`, remove legacy Electron/Fastify/Socket.IO artifacts, and run full 1,000-cycle stress test.

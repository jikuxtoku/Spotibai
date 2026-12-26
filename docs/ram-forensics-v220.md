# Spotibai v2.2.0 Real-World RAM Forensics Baseline

- **Date:** 2026-12-26
- **Commit / Binary:** `main` @ `b98ab9a` (`target/release/spotibai.exe`, `21.42 MB`, unmodified v2.2.0)
- **Host:** Windows 11 x64 (`16` logical cores, NVIDIA GPU)
- **Raw JSON:** [`docs/ram-forensics-v220.json`](ram-forensics-v220.json)
- **Note:** Captured with isolated temp `SPOTIBAI_PORTABLE_DIR` (never touching `%APPDATA%\Spotibai`).

---

## 1. Live User Minimized Snapshot (`PID 6288`, Before Closing)

| Role | Private WS | Total WS | Commit | Handles |
|---|---:|---:|---:|---:|
| `gpu-process` | `2.80 MB` | `5.13 MB` | **`191.99 MB`** | `603` |
| `wv2-browser` | `2.80 MB` | `7.66 MB` | `31.27 MB` | `1,273` |
| `rust-host` | `2.69 MB` | `6.59 MB` | `11.68 MB` | `470` |
| `crashpad-handler` | `0.30 MB` | `0.79 MB` | `2.96 MB` | `173` |
| `renderer` | `0.22 MB` | `0.54 MB` | **`73.26 MB`** | `327` |
| `utility:network.mojom.NetworkService` | `0.19 MB` | `0.48 MB` | `10.51 MB` | `357` |
| `utility:storage.mojom.StorageService` | `0.02 MB` | `0.02 MB` | `7.46 MB` | `203` |
| **Total** | **`9.02 MB`** | **`21.21 MB`** | **`329.13 MB`** | **`3,406`** |

Dedicated VRAM: **`95.71 MB`** | Shared GPU Memory: `0.30 MB`.

---

## 2. 4-Scenario Controlled Baseline (`perf-bench-tauri.ts --scenarios=realworld`)

| Scenario | Private WS | Total WS | Commit | Rust Host (Priv) | Dedicated VRAM | Shared GPU | GPU % | CPU % | Handles |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **S1 Cold Launch → Main Ready** (`828.3 ms`) | `127.14 MB` | `405.42 MB` | `484.46 MB` | `6.36 MB` | `92.93 MB` | `3.21 MB` | `0.00%` | — | `3,138` |
| **S2 Active Browsing + 84 Art + 48 kHz Audio** | **`201.33 MB`** | **`522.24 MB`** | **`532.77 MB`** | `10.21 MB` | **`264.60 MB`** | `26.05 MB` | `0.00%` | — | `3,542` |
| **S3 Unfocused / Occluded (30 s, playing)** | **`176.38 MB`** | **`513.22 MB`** | **`666.13 MB`** | `10.12 MB` | **`341.89 MB`** | `3.35 MB` | **`1.69%`** | `0.07%` | `3,660` |
| **S4 Minimized (30 s, playing natively)** | `21.09 MB` | `36.77 MB` | **`296.69 MB`** | `2.01 MB` | `94.81 MB` | `2.91 MB` | `0.00%` | `0.02%` | `3,586` |

### Per-Process-Role Breakdown

| Role | S1 Cold (Priv / Commit) | S2 Active (Priv / Commit) | S3 Occluded (Priv / Commit) | S4 Minimized (Priv / Commit) |
|---|---:|---:|---:|---:|
| `rust-host` | `6.36 / 8.81 MB` | `10.21 / 12.78 MB` | `10.12 / 12.59 MB` | `2.01 / 11.20 MB` |
| `wv2-browser` | `22.59 / 28.52 MB` | `24.95 / 32.86 MB` | `26.04 / 34.34 MB` | `1.75 / 32.40 MB` |
| `gpu-process` | `39.04 / 366.78 MB` | **`72.15 / 371.38 MB`** | **`70.10 / 527.69 MB`** | `2.96 / 169.65 MB` |
| `renderer` | `49.02 / 59.84 MB` | **`80.04 / 91.34 MB`** | `56.14 / 66.79 MB` | **`14.11 / 60.55 MB`** |
| `utility:NetworkService` | `5.78 / 10.70 MB` | `9.62 / 14.59 MB` | `9.12 / 14.05 MB` | `0.16 / 12.62 MB` |
| `utility:StorageService` | `2.76 / 7.16 MB` | `2.76 / 7.16 MB` | `2.76 / 7.16 MB` | `0.02 / 7.07 MB` |
| `crashpad-handler` | `1.61 / 2.65 MB` | `1.61 / 2.65 MB` | `2.09 / 3.50 MB` | `0.09 / 3.20 MB` |

---

## 3. CDP Heap, Image Decode & Compositor Findings

- **S1 Cold Launch:** `JSHeapUsed = 12.40 MB` (`Total = 19.32 MB`), `perfNodes = 354`, `domNodes = 225`, `1` loaded image (`1.00 MB` decoded RGBA).
- **S2 Active Browsing (84 remote covers):**
  - `JSHeapUsed = 14.78 MB` (`Total = 20.82 MB`) — JS heap is small; **decoded images & GPU textures dominate RAM!**
  - **`domImgElements = 84`**, **`uniqueLoadedUrls = 84`**, **`decodedRgbaMb = 116.54 MB`**, **`over500PxUnique = 80`**, `maxResDefaultCount = 12`, `dataUrlCount = 0`.
  - Every `56×56` thumbnail decoded full-resolution (`>500px` / `1280×720`) RGBA bitmaps, inflating `renderer` to `80.04 MB`, `gpu-process` to `72.15 MB` Private WS / `371.38 MB` Commit (`527.69 MB` Commit in S3!), and Dedicated VRAM from `92.93 MB` → `264.60 MB` → **`341.89 MB`**.
- **S3 Occluded (30 s behind maximized window):** Because `CalculateNativeWinOcclusion` is disabled and Tier 1/2 occlusion suspension does not exist yet, `gpu-process` **grew** from `371.38 MB` → **`527.69 MB` Commit** (`341.89 MB` Dedicated VRAM) and burned **`1.69%` GPU** while fully covered.
- **S4 Minimized (30 s playing):** `TrySuspend()` trimmed `rust-host` and `wv2-browser`, yet `renderer` held **`14.11 MB` Private WS** (`60.55 MB` Commit) and `gpu-process` held **`169.65 MB` Commit** (`94.81 MB` Dedicated VRAM).

---

## 4. MiniPlayer 50× Toggle Stress Baseline (`stress-test-tauri.ts --cycles=40 --mini-toggles=50`)

- **Before (`mini 0`):** `122.95 MB` Private WS | `3,281` handles
- **After (`mini 50`):** **`148.77 MB` Private WS** | **`3,504` handles**
- **50× Toggle Delta:** **`+25.82 MB`** Private WS | **`+223` handles** (leaks every create/destroy cycle)
- **Peak during toggle burst:** `155.71 MB` | `3,516` handles
- **`yt-dlp.exe` leaked:** `0`

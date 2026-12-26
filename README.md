# Spotibai

**Spotibai** is a standalone, minimalist Windows desktop music player powered by **Tauri v2 + 100% Native Rust** (native 48 kHz dual-deck WASAPI audio & SIMD DSP engine, bundled SQLite, native Win32 SMTC/DWM/Power integration, and a native multi-source engine for YouTube Music, SoundCloud, Spotify mirroring, and local lossless files) — with zero Electron, zero Node.js runtime, and zero Java required.

---

## Key Features
- **Instant Startup & Ultra-Light Footprint:** Pure Rust host (`~21.8 MB` portable `.exe`) + shared Windows WebView2 shell — cold-starting in **~372 ms p50** (engine boot **~14 ms**), **~82 MB** visible idle / **~3.5–18 MB** occluded or minimized with `ICoreWebView2_3::TrySuspend()`, **~146 MB** active with 83 covers + 48 kHz audio, **0.01%** idle CPU, and **0%** idle/background GPU.
- **Native Rust Discord Rich Presence:** Built-in Windows named-pipe IPC (`\\.\pipe\discord-ipc-0..9`) enabled out of the box with live `Listening to Spotibai` progress bar, album art + Spotibai corner badge, optional source link button, `< 1 MB` RAM / `0.0%` idle CPU, and a live preview card in **Settings → Integrations → Discord Rich Presence**.
- **Native 48 kHz Dual-Deck WASAPI Audio & Zero-Alloc SIMD DSP:** Direct `symphonia` decoding, gapless / `0–12 s` equal-power crossfade dual-deck playback, lock-free SPSC ring buffers (`0` heap allocations on the RT callback), AVX2+FMA / SSE4.2 15-band EQ with 16 audiophile presets, Hermite pitch/speed FX, partitioned FFT room reverb, LUFS loudness normalization, `-1 dBTP` soft-knee limiter, and live WASAPI device recovery.
- **Multi-Source Search & Direct URL Playback (YT Music, Spotify, SoundCloud & Local PC):** Native Rust InnerTube client, SoundCloud v2 + parallel HLS fMP4 assembler, zero-config `open.spotify.com` URL mirroring (plus optional local OAuth credentials for keyword search & exact ISRCs), local lossless library scanning (`.flac`/`.wav`/`.mp3`/`.ogg`), and optional SHA-256 verified `yt-dlp.exe` failover with Win32 Job Object zero-zombie cleanup.
- **Windows Native Integration:** Native Win32 `SystemMediaTransportControls` (SMTC) so lock-screen & headset controls work even when WebView2 is suspended, DWM Acrylic/Mica backdrops with gaming-safe Alt-Tab transitions, PowerController (`Efficiency Mode: Off / Automatic / On`), system tray controls, and global hotkeys.
- **Fluid Liquid Morph UI:** Exact v2.1.0 React 19 / Tailwind CSS v4 / Framer Motion visual identity — GPU-composited Liquid Morph transitions, audio-reactive Canvas water-wave progress bar, Quick Jump (`Ctrl+K`), transparent Mini Player, multi-user profiles, 7 procedural surface textures, and custom background uploads with native Rust SIMD WebP pre-baking and WCAG AA (`>= 4.5:1`) auto color sync.
- **Accurate Listening Stats & Drop-In SQLite Compatibility:** Pause/buffer/seek-aware listening tracker with a 50% play-counting rule, 15 tables with reversible migrations (`001`–`003`), automatic pre-migration backups, and full compatibility with Spotibai v2.1.0 databases.
- **Installer + Zero-Trace Portable `.exe`:** Standard NSIS Windows installer (`%APPDATA%\Spotibai`) and standalone portable executable (auto-activates `<exe_dir>\data\` whenever the filename contains `portable` or an adjacent `portable.txt` / `.portable` marker exists).

---

## Native Rust + Tauri v2 Architecture

```text
Tauri v2 WebView2 Shell (React 19 + Tailwind v4 + Framer Motion + Zustand)
  └── 4 thin boundary adapters (tauriBridge, apiClient, socketClient, localAudioEngine)
        ├── spotibai:// custom asset protocol (SIMD WebP pre-baked art/backgrounds/textures)
        └── Typed Tauri IPC / Channels -> Native Rust Host (src-tauri/)
              ├── spotibai-audio        # 48 kHz dual-deck WASAPI + zero-alloc AVX2/SSE4.2 DSP
              ├── spotibai-sources      # InnerTube, SoundCloud HLS, Spotify mirror, yt-dlp, cache, lyrics, LAN remote
              ├── spotibai-db           # Bundled rusqlite (WAL, 15 tables, migrations 001–003)
              ├── spotibai-platform-win # Win32 SMTC, DWM Acrylic/Mica, PowerController, Tray, Hotkeys, Job Objects
              └── spotibai-core         # Shared domain types, state machine, EQ presets, palette extractor
```

---

## Download (Windows x64)
Download pre-built Windows binaries from the [GitHub Releases](https://github.com/jikuxtoku/Spotibai/releases) page:
- **Installer:** `Spotibai-<version>-x64.exe` (Start Menu + Desktop shortcuts, stores user data in `%APPDATA%\Spotibai`)
- **Portable:** `Spotibai-Portable-<version>.exe` (auto-detects portable mode from filename or adjacent `portable.txt` / `.portable` file; stores all data in `data\` next to the executable, leaving nothing in `%APPDATA%` or Registry)
- **Checksums:** Verify downloads against `SHA256SUMS.txt` attached to each release.

---

## System Requirements
- **End Users (Pre-built Releases):** Windows 10/11 (64-bit) with WebView2 Runtime (built into Windows 11). Zero Node.js, Electron, or Java required.
- **Building from Source:** Windows 10/11 (64-bit), **Rust stable**, **Node.js `24`** (`.nvmrc`), and **Git**.

---

## Build from Source
```bash
git clone https://github.com/jikuxtoku/Spotibai.git
cd Spotibai
npm install
npm run dev     # starts Vite renderer & Tauri v2 native Rust desktop app
npm run dist    # builds NSIS installer + Portable .exe + SHA256SUMS.txt in dist/
```

Additional developer commands:
```bash
npm run typecheck    # builds shared package & runs TypeScript checks
npm test             # runs UI unit tests + cargo test --workspace
npm run perf-bench   # Tauri v2 + Rust startup, IPC, CPU, GPU & RAM benchmarks
npm run stress       # 1,000-cycle WebView2 + Rust memory/handle leak stress test
```

---

## Technical Documentation
- **Benchmarks & Optimization Reports:** [`docs/ram-optimization-v221.md`](docs/ram-optimization-v221.md) (v2.2.1 real-world RAM pass) • [`docs/rust-optimization-report.md`](docs/rust-optimization-report.md) (v2.2.0 Rust migration)
- **EQ Presets:** 16 audiophile 15-band EQ presets (`25 Hz – 16 kHz`) across *Reference & Studio*, *Tonal & Mood*, and *Genres & Speech*.
- **Play-Counting Rule:** `Time Listened` accumulates strictly while `playing` (excluding paused, buffering, and seek-skipped spans); `Total Plays` increments once per playthrough after `>= 50%` real listening time (or `>= 30s` for streams).

### Discord Rich Presence
Discord Rich Presence is **enabled by default** and works out of the box using Spotibai’s built-in Discord Application ID (`1579796534587957282`).

To use your own custom Discord Application ID instead:
1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create a **New Application**.
2. Under **Rich Presence → Art Assets**, upload three square icons with these exact keys:
   - `spotibai_logo` — fallback artwork for local files or tracks without public HTTPS covers
   - `spotibai_icon` — small circular corner badge shown while playing
   - `spotibai_paused` — small circular corner badge shown while paused
3. Copy your **Application ID** and paste it into **Settings → Integrations → Discord Rich Presence** (or set `SPOTIBAI_DISCORD_CLIENT_ID` in your environment; see `.env.example`).

---

## Project Structure
```text
├── crates/
│   ├── spotibai-core/          # Shared serde types, state machine, DSP math, EQ presets, palette extractor
│   ├── spotibai-db/            # rusqlite bundled DB (15 tables, reversible migrations 001–003)
│   ├── spotibai-sources/       # InnerTube, SoundCloud v2/HLS, Spotify mirror, yt-dlp, cache, lyrics, LAN remote
│   ├── spotibai-audio/         # Native 48 kHz dual-deck WASAPI audio & SIMD DSP engine
│   └── spotibai-platform-win/  # Win32 DWM, SMTC, PowerController, Tray, Hotkeys, Portable paths, Job Objects
├── src-tauri/                  # Tauri v2 app shell, 3 windows (Splash, Main, Mini), spotibai:// protocol
├── apps/re-zero/               # Preserved React 19 + Tailwind CSS v4 + Framer Motion UI
├── packages/shared/            # Shared TypeScript schemas, constants & types
├── scripts/                    # dist.ts, run-tests.ts, perf-bench-tauri.ts, stress-test-tauri.ts, build-pgo.ps1
└── .github/workflows/          # Tag-based Windows release workflow (release.yml)
```

---

## Disclaimer & License
- **Terms of Service Disclaimer:** Spotibai is a local media player and audio DSP client. Users are solely responsible for complying with the Terms of Service and copyright laws of any music sources or streams they configure.
- **License:** MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

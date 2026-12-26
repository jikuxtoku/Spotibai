# Changelog

All notable changes to **Spotibai** are documented in this file.

## [2.2.1] - 2026-12-26

### Real-World RAM & GPU Optimization Pass
- **Visible Idle RAM Cut in Half:** Reduced non-CDP visible idle Private Working Set from `165.2 MB` → **`81.97 MB`** (**-50.4%**; Rust host **`1.15 MB`**).
- **18× Smaller Decoded Artwork Memory:** Added an SSRF-guarded `spotibai://remote-art` WebP disk-LRU proxy (`160/280/544` buckets) and native Rust `image_extract_pastel_theme`, cutting decoded `<img>` RGBA across 83 album covers from `116.54 MB` → **`6.45 MB`** (**-94.5%**), active browsing + 48 kHz playback to **`146.50 MB` Priv WS**, and dedicated VRAM to **`133.41 MB`** (**-49.6%**).
- **True Background & Occluded Suspension:** Restored `CalculateNativeWinOcclusion`, added a Win32 `GetForegroundWindow()` + `DWMWA_EXTENDED_FRAME_BOUNDS` 3-tier memory state machine (`Normal → LowUnfocused → TrySuspend`), and suppressed non-essential emits while suspended — dropping occluded RAM from `176.38 MB` → **`3.51 MB` Priv WS** (`0.00%` GPU).
- **Zero-Leak MiniPlayer & Leaner Rust Host:** Pooled lazily-created `MiniPlayer` (hidden & suspended on close, eliminating the 50× toggle leak: **`+0.15 MB` flat** across `#20→#50`), added lazy off-RT-thread `PartitionedReverb`, 64 KiB `BufferedFileSource` (`< 500 µs` seeks), `8 MiB` SQLite mmap + `shrink_memory()`, and tighter source/HTTP caches.
- **Faster Cold Startup:** **`372.5 ms` p50** (`14 ms` engine boot — **2.54× faster** than Electron v2.1.0). See [`docs/ram-optimization-v221.md`](docs/ram-optimization-v221.md) for full before/after forensics.

### Critical P0 Bug Fixes
- **Library Playlist Crash Fixed:** Moved `symphonia` probing, decoder init, and initial seek onto the dedicated `"spotibai-decode"` OS thread (`spawn_decoder_async`), eliminating the Tokio `block_on`-inside-runtime panic when playing uncached remote playlist tracks. Added atomic HTTP Range cancellation, zero-byte/corrupt disk-cache purge & live retry, blank URI filtering, and `Track` serde hardening.
- **Autoplay Fixed (Visible & Minimized/Suspended):** Fixed the `RelatedTracksRequest` serde mismatch (`track` with legacy `seedTrack` alias), added `WEB_REMIX` (`RDAMVM`) fallback and progressive recent-history relaxation so autoplay never dead-ends, latched Deck A EOF once (`ended_latched`) with a frontend in-flight advance lock, wired `player:sync` UI↔Rust state sync, and implemented autonomous Rust autoplay while WebView2 is `TrySuspend()`ed.

### New Feature — Native Rust Discord Rich Presence
- **Direct Windows Named-Pipe IPC (`\\.\pipe\discord-ipc-0..9`):** Implemented natively in Rust (`< 1 MB` RAM, `0.0%` idle CPU, zero extra crates), staying live when minimized/suspended and clearing immediately on app exit.
- **Works Out of the Box:** Enabled by default using Spotibai's built-in Discord Application ID (`1579796534587957282`; optionally overridable in Settings or via `SPOTIBAI_DISCORD_CLIENT_ID`). Supports **`Listening to Spotibai`** (live speed-scaled progress bar) and **`Playing Spotibai`**, crisp album art + Spotibai corner badges, optional source link button, and a **Settings → Integrations → Discord Rich Presence** glass card with a real-time Activity Preview.

---

## [2.2.0] - 2026-12-25

### Tauri v2 + 100% Native Rust Migration
- **Zero Electron / Zero Node.js Runtime:** Migrated the entire backend, SQLite layer, multi-source audio engine, Windows platform integration, and real-time audio/DSP engine to **Tauri v2 + 100% native Rust** (`434` npm packages removed — eliminating Electron, Node.js, Fastify, Socket.IO, `better-sqlite3`, Web Audio API, and loopback HTTP audio proxying).
- **100% Visual & Database Parity:** Preserved the exact Spotibai v2.1.0 React 19 / Tailwind CSS v4 / Framer Motion UI pixel-for-pixel (only the 4 transport/engine boundary adapters were swapped) and maintained drop-in SQLite compatibility across all 15 tables and reversible migrations (`001`–`003`).
- **Native 48 kHz Dual-Deck WASAPI Audio & Zero-Alloc SIMD DSP (`spotibai-audio`):** `symphonia` decoding, gapless/equal-power crossfade dual-deck playback, lock-free SPSC ring buffers (`0` heap allocations verified on the real-time audio callback), SoA **AVX2+FMA / SSE4.2 15-band EQ** (`11.59 µs` per 10 ms frame), Hermite pitch/speed FX, partitioned FFT room reverb, LUFS loudness normalization, `-1 dBTP` soft-knee limiter, and live WASAPI device recovery.
- **Native Multi-Source Engine & Win32 Platform Layer (`spotibai-sources`, `spotibai-platform-win`):** Native Rust InnerTube (YouTube / YT Music), SoundCloud v2 + parallel HLS fMP4 assembler, Spotify mirroring, optional `yt-dlp.exe` failover with **Win32 Job Object** zero-zombie cleanup, native Windows SMTC (`windows-rs`), Win32 DWM Acrylic/Mica, PowerController, Tray, Global Hotkeys, and automatic zero-trace **Portable Mode** detection (`Spotibai-Portable-2.2.0.exe` or adjacent `portable.txt` / `.portable` marker).

### CPU, GPU/VRAM & RAM Optimizations (Verified vs v2.1.0)
- **WebView2 Suspension (`ICoreWebView2_3::TrySuspend`):** Minimized/hidden windows suspend WebView2 cleanly (0% GPU) while native Rust playback, crossfade, SMTC, global hotkeys, and tray controls keep running seamlessly.
- **`spotibai://` Custom Asset Protocol & SIMD Image Baking:** Replaced base64 IPC image payloads and offscreen `<canvas>` spikes with streaming `spotibai://` URLs and native Rust `fast_image_resize` WebP pre-baking.
- **Measured Improvements vs Electron v2.1.0:**
  - **Cold Startup:** **`434.5 ms` p50** vs `947.4 ms` (**2.18× faster**; engine boot **`17.0 ms`** vs `74.5 ms`)
  - **Idle RAM (Minimized, Private WS):** **`52.39 MB`** vs `177.6 MB` (**3.39× smaller**; Rust host **`0.76 MB`** suspended / **`6.16 MB`** visible)
  - **Idle CPU:** **`0.01%`** minimized / **`0.03%`** visible vs `0.10%` (**10× lower**)
  - **Windows Package Size:** **`7.38 MB`** NSIS installer vs `144.78 MB` (**19.6× smaller**) / **`21.42 MB`** portable `.exe` vs `132.15 MB` (**6.17× smaller**)
  - **Stress Test:** 1,000 cycles with **`0`** leaked handles, DOM nodes, or `yt-dlp.exe` processes

### Stability & Visual Polish Fixes
- Eliminated white window flashes on StartupSplash, Main, and MiniPlayer via hidden creation, synchronous pre-paint theming, and the `app_surface_ready` painted-frame reveal handshake.
- Resolved profile-selection crashes by binding the Tokio runtime handle across async Tauri commands and `SourceService` background tasks.
- Restored local profile avatar loading (`avatar_path`) and fixed `QUNS_BUSY` falsely activating Efficiency Mode and pausing dynamic animations.

---

## [2.1.0] - 2026-12-22

### New & Improved
- **Multi-User Profiles:** `"Who's listening?"` profile picker, top-left Quick Switcher, and isolated libraries, playlists, stats, themes, EQ, and recommendations per profile.
- **CPU, GPU & VRAM Optimizations + Efficiency Mode:** Added **Efficiency Mode** (`Off / Automatic / On`) in tray & Settings, 0% idle/background GPU usage, pre-baked backgrounds & 2× texture tiles, 30 FPS water wave, virtualized track lists, and zero-thrash hover scrubbing.
- **Gaming & Alt-Tab Smoothness Fixes:** Removed background PowerShell/C# probes on window blur, deferred Win32 Acrylic material transitions on Alt-Tab to eliminate freezes, and throttled background cache downloads while unfocused to prevent in-game lag spikes.

---

## [2.0.1] - 2026-12-15

### Fixes
- Fixed timestamp-seeking buffering and lag for smoother playback transitions.

---

## [2.0.0] - 2026-12-15

### In-Process Multi-Source Audio Engine (Zero Java / Zero Lavalink)
- **Complete Lavalink & Java Removal:** Replaced the external Lavalink v4 JVM server and `jlink`-trimmed JRE 21 with a unified, in-process TypeScript **`AudioSourceService`** hosted directly inside Electron's main process (`EngineHost`) — eliminating all `java.exe` processes, child Node backend servers, and PID files.
- **Primary `youtubei.js` v18.3 Engine:** Added in-process YouTube Music / YouTube search, playlist resolution, artist profiles (`getArtist`), Up Next recommendations, and 48 kHz Opus / AAC direct stream extraction with disk-backed `UniversalCache`, `retrieve_player: false` low-memory mode, and strict in-memory `expire - 15m` URL caching (never persisted to SQLite).
- **Multi-Source Providers (SoundCloud + Spotify Mirroring):**
  - **SoundCloud Public API v2:** Automatic public `client_id` discovery with disk caching, single `401`/`403` auto-refresh, SQ `aac_160k` HLS fMP4 parallel assembly with full HTTP `206 Partial Content` / `Accept-Ranges: bytes` seeking + disk caching (preventing Chromium's 10-second non-seekable fMP4 cutoff), and `yt-dlp` fallback.
  - **Spotify Zero-Config URLs & Optional OAuth Mirroring:** Instant resolution of `open.spotify.com` tracks, albums, playlists, and artists out of the box (plus optional local Client Credentials in **Settings → Sources** for full keyword search & exact ISRCs), matched to YouTube Music via ISRC + duration/version scoring and cached in SQLite via reversible **Migration v2 (`002_spotify_mirror_cache`)**.
  - **Canonical Track IDs (`yt:`, `sc:`, `sp:`, `local:`):** Cross-source track identification with full backward compatibility for legacy bare 11-character YouTube IDs in SQLite.
- **Pinned & Self-Updating `yt-dlp.exe` Failover (`2026.12.12`):** SHA-256 verified bundled `yt-dlp.exe` with automatic HTTP `403`/`410` failover, 2-pass fast extraction (with `--js-runtimes node:<electron>` fallback for JS-gated tracks), `AbortSignal` + `taskkill /t /f` zero-zombie cleanup, and portable-safe in-app self-updater (`<userData>/bin/yt-dlp.exe`).

### Startup Experience, Multi-Source UI & Windows Native Polish
- **Compact `300×350` Discord-Style Frameless Splash:** Redesigned `StartupSplash` for a centered transparent `300×350` window with hover-revealed `×` abort, GPU-only liquid-pulse halo, live engine stages + `scaleX` progress bar, rotating startup tips, `450 ms` anti-flicker floor, smooth opacity reveal, and Offline/Failure view with **Retry**, **Open Offline**, and expandable **Details / Logs** (`300×460`). Verified at 100%, 125%, and 150% DPI.
- **Multi-Source Search, Quick Jump & Settings → Sources:** Added `All | YT Music | Spotify | SoundCloud` (+ `Local PC`) `<LiquidMorphPill>` tabs, non-blocking progressive `All` fan-out, direct URL paste actions (Play, Play Next, Add to Queue, Import Playlist), optional local Spotify credentials + `yt-dlp.exe` updater in **Settings → Integrations → Sources**, and updated TopBar status pill (`Audio Ready` / `Fallback Active` / `Offline`).
- **Windows SMTC Media Controls & Audio Output Device Recovery:** Added `MediaSessionController` (`navigator.mediaSession` metadata, 96/256/512 artwork, `playbackState`, clamped `setPositionState`, and play/pause/prev/next/seekto/stop handlers with leak-free teardown), `AudioContext` `statechange` + `mediaDevices` `devicechange` recovery in `LocalAudioEngine`, and changed fresh-install `minimizeToTray` default to `false`.

### Performance & Packaging Gains (Verified via `npm run bench` & `npm run dist`)
- **Cold Startup Time:** **947 ms p50** / 999 ms p95 (engine boot **74.5 ms p50**) — down from ~8,500 ms (**-89%**).
- **Search & Playback Latency:** YT Music search **323 ms p50**, `All` first results **316 ms p50**, Primary TTFA **395 ms p50**, Pre-Resolved Queue Skip **21.9 ms p50**, Range Proxy Seek **1.4 ms p50**, Cached Artist Profile **1.3 ms p50**.
- **Idle Footprint:** **177.6 MB** private working set across 4 Electron processes (`< 220 MB`), **0.1%** average idle CPU minimized for 30s (`< 1%`), **+0.00 MB** heap delta across 1,000 stress cycles (`npm run stress`).
- **Windows Package Size Reduction:** NSIS Installer **144.78 MB** (down from 248.6 MB, **-103.82 MB / -41.8%**); Zero-Trace Portable `.exe` **132.15 MB** (down from 232.1 MB, **-99.95 MB / -43.1%**).

---

## [1.0.0] - 2026-12-14

### Architecture & Standalone Audio Engine
- **Zero-Discord Standalone Architecture:** Completely removed all Discord bot, voice channel, RPC, dependencies, settings, and credentials. Spotibai now runs 100% locally with **Lavalink v4** used solely via REST for track search/resolution and **Web Audio API (48 kHz dual-deck)** for local speaker playback.
- **Bundled JRE 21 & Managed Lavalink Lifecycle:** Automatically starts and stops a local loopback-only (`127.0.0.1`) Lavalink v4 server using a `jlink`-trimmed Eclipse Temurin JDK 21 runtime (`-Xms128m -Xmx512m`), per-install random password, automatic port-conflict fallback, and PID-tracked crash-orphan cleanup.
- **Single Player State Machine (`PlayerStateMachine`):** Centralized `idle → loading → buffering → playing ⇄ paused → ended / error` state machine with monotonic `sessionId` guards, pre-buffering, auto-recovery, and `AnalyserNode` amplitude output.
- **Crash-Safe Session Persistence:** Automatically saves active track, exact timestamp, queue, volume, EQ preset, speed/FX, and theme on a throttled cadence and via `sendBeacon` on app close, restoring paused at the exact position without auto-playing.

### Motion, Controls & Audiophile DSP
- **Liquid Morph Transition System:** Built reusable GPU-composited `<LiquidMorphView>`, `<LiquidMorphPill>`, and `<LiquidCollapse>` primitives with interruption safety and `prefers-reduced-motion` fallbacks across views, Speed ↔ EQ tabs, and Settings sections.
- **Silky Speed & FX Scroll Wheel:** Flipped wheel/drag direction (right increases, left decreases) with frame-rate-independent 60/120 FPS spring inertia, magnetic detent snapping, and throttled audio commits.
- **15-Band Audiophile EQ & Perceptual Volume:** Added 16 documented audiophile EQ presets in 3 collapsible Liquid Morph groups (+ custom presets), pop-free `linearRampToValueAtTime` gain transitions, automatic anti-clipping headroom pre-amp + `-1 dBTP` limiter, leak-free pointer-capture faders, and an always-visible compact inline volume slider (logarithmic/perceptual curve, mute memory, wheel support, zero hover pop-out or layout shift).
- **Audio-Reactive Water Wave Progress Bar:** Added a 2× DPR-capped Canvas 2D liquid wave across the filled playback bar that reacts to live audio amplitude, calms to 0 Hz when paused, and pauses when hidden or unfocused.
- **Compact Frameless Startup Splash Window & Strict Lavalink Readiness Gate:** Dedicated `420×300` centered frameless transparent splash window that keeps the main window hidden until Lavalink passes a 3-stage verification (process bound → authenticated `/v4/info` HTTP 200 with loaded source managers → `/api/health` `lavalinkConnected: true`), with Retry and expandable View Logs on failure.
- **Dedicated Transparent Mini Player & App-Wide DPI Surface Audit:** Moved the Mini Player into its own frameless transparent always-on-top window bridged via IPC to the main window's active Web Audio engine (zero grey outer box, clean inset rounded progress bar), and resolved subpixel DPI border bleed, double range tracks, and corner clipping across all overlays.

### Discovery, Library, Stats & Theming
- **Accurate Listening Stats & Versioned SQLite Migrations:** Fixed `Time Listened` to record only real elapsed listening time (excluding paused, buffering, and seek-skipped spans), enforced the documented 50% play-counting rule (with an accessible hover/focus info tooltip), added versioned reversible SQLite migrations with automatic pre-migration backups, and redesigned the 4 stat cards with layered glass depth, theme-synced glows, consistent `tabular-nums`, and staggered `IntersectionObserver` scroll-reveal.
- **Artist Profiles:** Clicking any artist name opens a cached Artist Profile with an unclipped ambient-tinted hero header (verified at 100%/125%/150% Windows DPI scaling), top tracks, albums, play/shuffle-all, and a documented popularity ranking that hides unavailable sort metrics.
- **Quick Jump (`Ctrl+K`) Non-Interrupting Track Actions & Right-Click Context Menu:** Right-clicking any track in Quick Jump opens the animated portal `TrackContextMenu` cleanly above the modal (two-stage `Esc`, Add to Playlist submenu + New Playlist, Like/Unlike, Go to Artist, Play Next, Add to Queue, Copy Link), alongside inline hover action buttons, clickable artist links, and `Shift+Enter` / `Alt+Enter` multi-queue shortcuts that never interrupt active playback.
- **Procedural Textures & Custom Backgrounds with WCAG AA Auto Color Sync:** Added 7 lightweight procedural surface textures and safe custom background uploads (magic-byte validation, 15 MB cap, automatic 2560px downscaling, isolated storage) with deterministic k-means palette extraction and guaranteed `>= 4.5:1` WCAG AA contrast enforcement.

### QA, Packaging & Open-Source Readiness
- **Automated Memory-Leak Stress Suite (`npm run stress`):** 1,000-cycle Playwright Electron stress test with `--expose-gc`, CDP DOM/listener counters, dev-mode live resource telemetry (`Ctrl+Shift+D`), and MemLab scenarios — verified **+0.00 MB** heap delta after GC.
- **Windows NSIS Installer & Zero-Trace Portable `.exe`:** Self-contained Windows x64 builds bundling Electron, the backend (`ELECTRON_RUN_AS_NODE`), Lavalink v4 JAR, and trimmed JRE 21 — requires no pre-installed Node.js or Java, with code-signing env var readiness and SHA-256 checksums.
- **Open-Source Release:** MIT `LICENSE`, `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`, `.env.example`, `.nvmrc`, checksum-verified `npm run setup`, and tag-based GitHub Actions release workflow.

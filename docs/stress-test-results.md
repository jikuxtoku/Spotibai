# Spotibai Memory-Leak & Process Stress Test Results

- **Date:** 2026-12-21T04:24:15.975Z
- **Total Cycles:** 1000 (sampled every 100 cycles with forced GC)
- **Status:** PASS (Flat memory trend after GC, 0 leaked processes)
- **JS Heap (warm-up → final):** 9.54 MB → 9.54 MB (Δ +0.00 MB)
- **DOM Nodes (warm-up → final):** 1136 → 331 (Δ -805)
- **CDP Event Listeners (warm-up → final):** 468 → 377 (Δ -91)
- **Max Active rAF Loops:** 0
- **Max Live AudioNodes:** 0
- **Leaked `yt-dlp.exe` Processes:** 0 in-app / 0 OS (peak 0)
- **OS `java.exe` Processes:** 0 (zero Java runtime)

| Cycle | Elapsed (s) | JS Heap (MB) | DOM Nodes | CDP Listeners | Hook Listeners | rAF Loops | AudioNodes | yt-dlp |
|------:|------------:|-------------:|----------:|--------------:|---------------:|----------:|-----------:|-------:|
| 0 | 3.7 | 9.54 | 261 | 360 | 323 | 0 | 0 | 0/0 |
| 100 | 7.2 | 9.54 | 1136 | 468 | 332 | 0 | 0 | 0/0 |
| 200 | 11.3 | 9.54 | 910 | 450 | 341 | 0 | 0 | 0/0 |
| 300 | 15.7 | 9.54 | 1180 | 471 | 360 | 0 | 0 | 0/0 |
| 400 | 19.3 | 9.54 | 1428 | 490 | 364 | 0 | 0 | 0/0 |
| 500 | 23.2 | 9.54 | 910 | 450 | 371 | 0 | 0 | 0/0 |
| 600 | 27.7 | 9.54 | 1180 | 473 | 389 | 0 | 0 | 0/0 |
| 700 | 31.3 | 9.54 | 1180 | 472 | 392 | 0 | 0 | 0/0 |
| 800 | 34.9 | 9.54 | 1158 | 478 | 396 | 0 | 0 | 0/0 |
| 900 | 39.3 | 9.54 | 1180 | 470 | 416 | 0 | 0 | 0/0 |
| 1000 | 42.8 | 9.54 | 1428 | 490 | 420 | 0 | 0 | 0/0 |
| 1055 | 43.9 | 9.54 | 331 | 377 | 414 | 0 | 0 | 0/0 |

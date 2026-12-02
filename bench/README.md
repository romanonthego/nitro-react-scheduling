# Reproducing the measurements

What is here:

| path | what |
|---|---|
| `app/src/BenchApp.tsx` | app root; `SCENE` picks the sheet (`run_matrix.py`) or the tap scene (`run_taps.py`) |
| `app/src/bench/LiveSheetBench.tsx`, `driver.ts`, `grid.ts` | the live spreadsheet scene, its rAF driver and the macrotask/barrier probe |
| `app/src/bench/TapBench.tsx` | the tap / keystroke / heavy-transition scene |
| `app/src/bench/impl.ts` | label written into the logs, and `run` / `smoke` mode |
| `patches/nitro-ui-runtime@0.2.1.bench.patch` | patch 01 plus a probe-only `mode` argument (0 `Handler.post`, 1 async Message, 2 `postAtFrontOfQueue`) and a `setImmediate` call counter |
| `patches/nitro-ui-renderer@0.2.1.bench-flushsync.patch` | bench only: exposes the renderer's `flushSync` as `globalThis.__benchFlushSync` for the `flush` arm |
| `patches/alpha.18/` | the alpha.18 bench patch behind the alpha.18 data |
| `scripts/build_arm.sh` | builds one release APK per arm and scene |
| `scripts/run_matrix.py`, `summarize.py` | sheet runs and the sheet tables |
| `scripts/run_taps.py`, `summarize_taps.py` | tap runs and the tap tables |
| `data/*.jsonl` | the raw results behind the tables in the top-level README |

## Steps

1. Create an app on `nitro-ui-*@0.2.1` (the packages were called
   `react-nitro-*` up to alpha.18). It needs Bun:
   ```bash
   bunx create-nitro-ui@0.2.1 Bench --no-install
   ```
2. Copy `app/src/*` into the app's `src/`, delete the template `App.tsx` and
   make `src/index.tsx` mount the bench:
   ```ts
   import { registerApp } from 'nitro-ui-renderer'
   import { BenchApp } from './BenchApp'
   registerApp(BenchApp)
   ```
3. In `android/app/build.gradle.kts`, read the application id from the
   environment so arms install side by side:
   ```kotlin
   applicationId = System.getenv("BENCH_APP_ID") ?: "com.example.yourapp"
   ```
4. Build each arm. The last argument is the scene (`sheet` by default, or
   `tap`); the script sets `SCENE` in `src/BenchApp.tsx` itself:
   ```bash
   bench/scripts/build_arm.sh path/to/app stock
   bench/scripts/build_arm.sh path/to/app a-native
   bench/scripts/build_arm.sh path/to/app ab tap
   ```
   Arms: `stock`, `a-js` (02a + 02b), `a-native` (the bench runtime patch,
   async Message), `ab` (a-native + 03), `sync` (04), `a-sync` (a-native +
   04), `flush` (stock, but the driver dispatches each frame inside
   `flushSync`).
   APKs land in `path/to/app/bench-apks/`, ids `com.example.bench.<arm>.<off|tap>`
   (hyphens dropped: `a-native` → `anative`).
5. Install them on one otherwise idle emulator and run, interleaved:
   ```bash
   ANDROID_SERIAL=emulator-5580 python3 bench/scripts/run_matrix.py --out sheet.jsonl --repeats 3 com.example.bench.stock.off com.example.bench.anative.off
   python3 bench/scripts/summarize.py sheet.jsonl
   ```
   ```bash
   ANDROID_SERIAL=emulator-5580 python3 bench/scripts/run_taps.py --out taps.jsonl --repeats 3 --heavy 8 com.example.bench.stock.tap com.example.bench.ab.tap
   python3 bench/scripts/summarize_taps.py taps.jsonl
   ```

`build_arm.sh` rewrites the `nitro-ui-*` entries of `patchedDependencies`
in the app's `package.json` and copies the patch files into `patches/`. bun
allows one patch per package, which is why the bench runtime patch is a
standalone copy of patch 01 rather than a delta on top of it.

## Display metrics

On 0.2.1 the sheet scene also logs, per window, `displayMedian` /
`displayP95` (ms from the rAF dispatch to the start of the frame that shows
it), `displayFramesMedian` (in frames) and `inFrame` (commits that landed
inside the same frame callback as their dispatch). The model behind it is in
the comment on `recordPresent` in `driver.ts`: a commit made inside the
animation callback is drawn by that frame's traversal; any later commit
waits for the next frame plus one. It assumes the render thread finishes
each frame within a vsync.

## Arm names in the data files

In the 0.2.1 files (`sheet-0.2.1.jsonl`, `taps-0.2.1.jsonl`) the `arm` field
is the application id's fourth segment, so hyphens are gone: `ajs` is `a-js`,
`anative` is `a-native`, and **`async` is the `a-sync` arm** (a-native + 04),
not anything to do with async messages on its own.

The alpha.18 data files come from our own app, whose ids used other names:

| in data | arm |
|---|---|
| `react` | stock |
| `reacta` | A, JS-only (patches 02a + 02b) |
| `reactna` | A, native async Message (patch 01) |
| `reactnf` | A, native `postAtFrontOfQueue` (bench patch, mode 2) |
| `reactsync` | blanket sync (patch 04 equivalent) |

`sheet-stock-vs-sync.jsonl` and `sheet-sync-noisy-run.jsonl` are alpha.17
builds and keep only the React arms of those runs.

## Not verified

- `build_arm.sh` produced every 0.2.1 APK behind the data, in an app made
  with the steps above. The alpha.18 APKs came from an equivalent script in
  our own app.
- The scenes were run only with the arms above, on an Android emulator.

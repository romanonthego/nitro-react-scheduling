# Reproducing the measurements

What is here:

| path | what |
|---|---|
| `app/src/BenchApp.tsx` | app root; `SCENE` picks the sheet (`run_matrix.py`) or the tap scene (`run_taps.py`) |
| `app/src/bench/LiveSheetBench.tsx`, `driver.ts`, `grid.ts` | the live spreadsheet scene, its rAF driver and the macrotask/barrier probe |
| `app/src/bench/TapBench.tsx` | the tap / keystroke / heavy-transition scene |
| `app/src/bench/impl.ts` | label written into the logs, and `run` / `smoke` mode |
| `patches/react-nitro-runtime@0.0.1-alpha.18.bench.patch` | patch 01 plus a probe-only `mode` argument (0 `Handler.post`, 1 async Message, 2 `postAtFrontOfQueue`) and a `setImmediate` call counter |
| `scripts/build_arm.sh` | builds one release APK per arm (untested end to end, see below) |
| `scripts/run_matrix.py`, `summarize.py` | sheet runs and the sheet tables |
| `scripts/run_taps.py`, `summarize_taps.py` | tap runs and the tap tables |
| `data/*.jsonl` | the raw results behind the tables in the top-level README |

## Steps

1. Create a React Nitro app with the official installation guide, on
   `react-nitro-*@0.0.1-alpha.18`, using bun.
2. Copy `app/src/*` into the app's `src/` and mount `BenchApp` as the root
   component. The scenes import a `.ttf`; if your template does not handle
   font imports, swap `font={mono}` for the default font.
3. In `android/app/build.gradle.kts`, read the application id from the
   environment so arms install side by side:
   ```kotlin
   applicationId = System.getenv("BENCH_APP_ID") ?: "com.example.yourapp"
   ```
4. Build each arm (sheet scene: `SCENE = 'sheet'`; tap scene: set
   `SCENE = 'tap'` and pass `tap`):
   ```bash
   bench/scripts/build_arm.sh path/to/app stock
   bench/scripts/build_arm.sh path/to/app a-native
   bench/scripts/build_arm.sh path/to/app a-js
   bench/scripts/build_arm.sh path/to/app ab tap
   ```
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

`build_arm.sh` rewrites the `react-nitro-*` entries of `patchedDependencies`
in the app's `package.json` and copies the patch files into `patches/`. bun
allows one patch per package, which is why the bench runtime patch is a
standalone copy of patch 01 rather than a delta on top of it.

## Arm names in `data/`

The data files come from our own app, whose ids used other names:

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

- `build_arm.sh` was syntax-checked, not run in a fresh app. The measured
  APKs came from an equivalent script.
- The scenes were run only with the arms above, on an Android emulator.

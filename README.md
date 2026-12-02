# Nitro UI (formerly React Nitro): scheduler latency and event priority on Android

Two findings about how React updates get scheduled in
[Nitro UI](https://www.npmjs.com/package/nitro-ui-renderer) (published as
`react-nitro-*` up to `0.0.1-alpha.18`, renamed to `nitro-ui-*` in 0.2), with
patches, a benchmark app and raw data so you can check them yourself.

**The patches in `patches/` target the published npm packages
`nitro-ui-runtime`, `nitro-ui-core` and `nitro-ui-renderer` at `0.2.1`.** Each
one applies cleanly (`git apply --check`) to the extracted npm tarballs:

| package | tarball sha1 |
|---|---|
| nitro-ui-runtime@0.2.1 | `44cccb1d5e0ac4539a8c787c0b45d79467aa7349` |
| nitro-ui-core@0.2.1 | `2846291665e206fe07c2a717155655d23b1bf886` |
| nitro-ui-renderer@0.2.1 | `9476df006a303272541197581cf739bddd002aa7` |

The first round was done on `react-nitro-*@0.0.1-alpha.18`. Those patches are
kept in `patches/alpha.18/`, and every table below says which version it
comes from. Both findings reproduce on 0.2.1.

Everything here was measured on an **Android emulator only**. iOS was not run.

---

## Finding 1: the scheduler's macrotask waits ~9 ms behind the frame barrier

**What happens.** `scheduler@0.28` picks its macrotask at module init:
`setImmediate` if it exists, then `MessageChannel`, then `setTimeout(0)`. Nitro
UI has neither of the first two, so every scheduler task is a
`setTimeout(0)`. On Android that is `Handler.postDelayed`, a normal
(synchronous) looper message.

When a view is invalidated, `ViewRootImpl` posts a **sync barrier** on the main
looper until the next frame's traversal. Normal messages queued behind it wait;
only *asynchronous* messages pass. So a scheduler task posted right after a
view changed (the common case: an update just touched the tree) sits there
until the next vsync.

**The numbers, 0.2.1.** Latency from post to callback, 60 samples per cell,
median of 3 probe runs per build, ms. Rows that exist in several builds give
the range of the build medians:

| post | idle p50 | inside rAF p50 | **behind barrier p50** | behind barrier p90 |
|---|---|---|---|---|
| `setTimeout(cb, 0)` (stock build) | 0.05 | 0.05 | **8.88** | 10.10 |
| `setTimeout(cb, 0)` (all 6 builds) | 0.04–0.05 | 0.05–0.06 | **8.58–8.88** | 9.67–15.61 |
| `Handler.post` via JSI | 0.03–0.04 | 0.03–0.04 | **8.59–8.79** | 9.65–10.02 |
| `setTimeout(cb, NaN)` → async Message (patches 02a + 02b) | 0.03 | 0.05 | **0.04** | 0.07 |
| `__nitroPostTask` → async Message (patch 01) | 0.03–0.04 | 0.03–0.04 | **0.03–0.04** | 0.05 |
| `__nitroPostTask` → `postAtFrontOfQueue` | 0.03–0.04 | 0.03–0.04 | **0.03** | 0.05–0.06 |
| `setImmediate` as installed by 01 or 02a | 0.04–0.05 | 0.05–0.06 | **0.04** | 0.06–0.08 |

(`bench/data/sheet-0.2.1.jsonl`, the `macrotask` records.) Without patch 02b,
`setTimeout(cb, NaN)` is an ordinary timer and waits like `setTimeout(cb, 0)`
(8.69–8.84 ms in the other builds).

The same probe on alpha.18, median of 12 probe runs (4 builds × 3 repeats):

| post | idle p50 | inside rAF p50 | **behind barrier p50** | behind barrier p90 |
|---|---|---|---|---|
| `setTimeout(cb, 0)` (stock) | 0.04 | 0.03 | **8.76** | 10.01 |
| `Handler.post` via JSI | 0.03 | 0.03 | **8.86** | 10.05 |
| `setTimeout(cb, NaN)` → async Message (patch 02) | 0.03 | 0.03 | **0.03** | 0.05 |
| `__nitroPostTask` → async Message (patch 01) | 0.02 | 0.03 | **0.02** | 0.03 |
| `__nitroPostTask` → `postAtFrontOfQueue` | 0.03 | 0.02 | **0.02** | 0.03 |
| `setImmediate` as installed by patch 01 | 0.04 | 0.04 | **0.03** | 0.05 |

"Behind barrier" means the probe nudges a 1 px view (`setTranslation`) and
posts immediately, so a traversal and its sync barrier are in flight. The
plain `Handler.post` row shows it is the message type, not JS or JSI cost.

**The fix.** Give the scheduler a real `setImmediate` backed by an
**asynchronous** looper message, the Android equivalent of the web's
`MessageChannel` task: it runs before the next frame, after the current
message, in FIFO order with other scheduler tasks. Two variants:

- **Patch 01 (recommended):** a C++ JSI host function `__nitroPostTask(cb)` on
  the Android dispatcher. It keeps a FIFO deque of `jsi::Function`s and posts
  one `Message.setAsynchronous(true)` per task; each runs through the
  dispatcher's JS entry, so microtasks drain after it. `installGlobals`
  defines `setImmediate`/`clearImmediate` on top when `setImmediate` is
  missing. We picked the async message over `postAtFrontOfQueue`: both skip
  the barrier, but front-of-queue jumps ahead of input and other work already
  queued, and it showed one 16 ms outlier window in the sheet run.
- **Patches 02a + 02b (JS-only alternative):** `setImmediate = cb =>
  setTimeout(cb, NaN)`, with `HybridTimers.kt` posting a non-repeating `NaN`
  timer as an async message. Smaller, but it changes what a user's
  `setTimeout(cb, NaN)` means on Android (it becomes an async message too),
  and on iOS `NaN` stays an ordinary 0 ms timer.

---

## Finding 2: updates inside input handlers get Default priority

**What happens.** The renderer's host config returns `DefaultEventPriority`
from `resolveUpdatePriority` whenever no priority is set. Nitro UI never
sets one for native input, so a `setState` in an `onTap` is a Default update:
it goes through the scheduler (Finding 1's macrotask) instead of committing as
`SyncLane` at the end of the event, as `react-dom` does for a `click`.
`react-dom` derives the priority from `window.event`:
click/keydown/input → Discrete, pointermove/scroll → Continuous, everything
else → Default.

**The fix (patch 03).** An event scope, the same model as `react-dom`:

- `runInEvent(priority, type, fn)` records the current event's priority, type
  and timestamp for the duration of the native callback.
- The host config resolves `currentUpdatePriority`, else the current event's
  priority, else `DefaultEventPriority`. `resolveEventType` and
  `resolveEventTimeStamp` read the same scope.
- Gesture callbacks: a recognizer in the `Changed` state (a move) is
  Continuous; begin/end/recognized tap is Discrete. `TextInput` listeners are
  Discrete.
- Transitions are unaffected by design: `startTransition` inside a tap still
  gets a transition lane. The tap test checks that it never commits with the
  sort: it did not, in any arm (0 of 66 sorts per arm).

**Note for upstream.** Nitro defines hybrid callback properties on the class
prototype as non-configurable accessors, so the patch wraps `Tap`, `Pan` and
`LongPress` recognizer classes and **shadows the callback property on each
instance**. That works but is a workaround. The right place is the
generated binding layer, where every native → JS callback for an input event
can enter the scope once.

**The numbers, 0.2.1.** Tap-driven scene (`TapBench.tsx`, `run_taps.py`):
160 rows × 8 cells under a sort band (state + a transition), a column band
(state only, every row re-renders), a filter field typed into with
`adb shell input`, and a band that starts a heavy transition (600 components
× 1 ms). Times from the handler's entry, 66 events per cell (22 per run × 3
runs, interleaved), ms:

| event | arm | commit p50 | commit p90 | effect p50 | committed before the next frame |
|---|---|---|---|---|---|
| keystroke | stock | 20.04 | 28.48 | 41.87 | **0%** |
| keystroke | A native (01) | 9.96 | 13.60 | 21.59 | 100% |
| keystroke | A + B (01 + 03) | 8.75 | 11.30 | 8.78 | 100% |
| keystroke | blanket sync (04) | 8.85 | 12.78 | 8.97 | 100% |
| sort tap | stock | 10.85 | 12.34 | 29.42 | 100% |
| sort tap | A native (01) | 10.99 | 13.91 | 26.81 | 100% |
| sort tap | A + B (01 + 03) | 12.08 | 13.85 | 12.12 | 100% |
| sort tap | blanket sync (04) | 12.03 | 15.09 | 12.09 | 100% |
| column tap | stock | 19.97 | 32.71 | 35.21 | 100% |
| column tap | A native (01) | 19.66 | 35.02 | 32.27 | 100% |
| column tap | A + B (01 + 03) | 22.16 | 38.49 | 22.63 | 100% |
| column tap | blanket sync (04) | 21.05 | 37.29 | 21.49 | 100% |
| **column tap during a heavy transition** (21 per arm) | stock | **601.68** | 623.89 | 619.05 | 0% |
| | A native (01) | **595.59** | 602.53 | 609.34 | 0% |
| | A + B (01 + 03) | **29.08** | 38.96 | 29.13 | 100% |
| | blanket sync (04) | **28.80** | 61.46 | 29.16 | 100% |

(`bench/data/taps-0.2.1.jsonl`; `summarize_taps.py` drops the first two
events of each kind per run.) What it shows:

- **Keystrokes are Finding 1, not Finding 2.** Typing invalidates the text
  field, so the stock scheduler task waits behind the barrier and every
  keystroke misses the next frame (20 ms). Patch 01 alone fixes it (10 ms,
  100% in the next frame); 03 trims another ~1 ms.
- **A plain tap is not slower on stock in this scene.** The Default task
  committed before the next frame anyway, probably because nothing was
  invalidated before the update, so no barrier was in the way. Under 03 these commits
  were 1–2.5 ms slower at p50.
- **The difference 03 makes is a tap during a transition.** With Default
  priority, a column tap while the heavy transition renders committed only
  after the whole transition, about 600 ms later, in every one of 21 taps.
  With 03 (or blanket sync) it committed in 29 ms, inside the next frame.
  This is React's own rule, not a Nitro bug: `getNextLanes` in
  react-reconciler 0.34 keeps rendering an in-progress transition when the
  new update is `DefaultLane`. Only a higher lane, such as the Discrete lane
  03 assigns, interrupts it.
- **Passive effects move to the commit** under 03, as with a `click` in
  react-dom: effect p50 equals commit p50 instead of trailing it by 11–22 ms.

**Yield check.** The heavy transition still yields under every arm, 03 and
blanket sync included, because a transition keeps its lane:

| arm | render p50 | animation frames during the render, p50 (min) |
|---|---|---|
| stock | 614 ms | 37 (36) |
| A native (01) | 611 ms | 36 (36) |
| A + B (01 + 03) | 702 ms | 40 (39) |
| blanket sync (04) | 706 ms | 40 (40) |

About one frame every 17 ms in all four. The transition takes ~90 ms longer
in the two arms where the tap commits during it, probably because the
interrupted render redoes work; we did not measure that directly.

---

## What these fixes do NOT fix: updates driven by `requestAnimationFrame`

The benchmark's main scene is a live spreadsheet updated from a
`requestAnimationFrame` loop. There the scheduler wait ("sched", rAF → commit
start) does not move with either fix, because a task posted from inside the
frame runs after that frame's own layout and draw work, whatever the message
type. The web behaves the same way: a `setState` in `rAF` is Default and
renders in a later task.

Sheet scene on 0.2.1, commit p50 ms [scheduler wait p50], median of 9
windows × 10 s per cell (3 windows × 3 repeats, interleaved;
`bench/data/sheet-0.2.1.jsonl`):

| scenario | stock | A, JS-only (02a + 02b) | A, native async (01) |
|---|---|---|---|
| sparse | 4.59 [3.19] | 4.26 [2.98] | 4.39 [3.07] |
| dense | 11.87 [4.42] | 11.45 [4.31] | 11.35 [4.31] |
| churn | 10.65 [4.83] | 9.98 [4.51] | 9.89 [4.41] |

All three hold 59–60 fps median, and every one of them puts the update on
screen **two frames** after the rAF that set it (33.2–33.3 ms, see "Dispatch
to display" below). The small differences are within run-to-run noise.

The same comparison on alpha.18, with a front-of-queue arm:

| scenario | stock | A, JS-only (02) | A, native async (01) | A, native front-of-queue |
|---|---|---|---|---|
| sparse | 4.07 [2.73] | 4.04 [2.75] | 4.06 [2.75] | 4.13 [2.81] |
| dense | 10.74 [4.20] | 10.48 [4.06] | 11.10 [4.20] | 11.06 [4.20] |
| churn | 11.01 [4.50] | 10.66 [4.25] | 10.95 [4.39] | 10.93 [4.36] |

(`bench/data/sheet-scheduler-arms.jsonl`.) This is the expected result,
recorded so nobody expects the scheduler fix to speed up animation-driven
updates.

---

## Dispatch to display: what sync actually buys on the rAF sheet

The commit numbers above are measured in JS. What a user sees is the frame
that first shows the update. On 0.2.1 the sheet also records, per update, the
time from the rAF callback that set state to the start of the frame that
displays it (model in `bench/README.md`, "Display metrics").

Median of 9 windows per cell; fps is the js fps median (lowest window):

| scenario | arm | displayed after | commit p50 [sched] | commit p95 | fps |
|---|---|---|---|---|---|
| sparse | stock | 33.31 ms (2 frames) | 4.59 [3.19] | 9.97 | 60 (58) |
| sparse | A native (01) | 33.31 ms (2 frames) | 4.39 [3.07] | 7.64 | 60 (60) |
| sparse | blanket sync (04) | **16.62 ms (1 frame)** | 1.67 [0.11] | 2.64 | 60 (57) |
| sparse | A native + sync | **16.62 ms (1 frame)** | 1.74 [0.12] | 2.81 | 59 (49) |
| sparse | flushSync at dispatch only | **16.62 ms (1 frame)** | 1.80 [0.04] | 2.87 | 60 (58) |
| dense | stock | 33.23 ms (2 frames) | 11.87 [4.42] | 14.97 | 60 (56) |
| dense | A native (01) | 33.24 ms (2 frames) | 11.35 [4.31] | 13.58 | 60 (58) |
| dense | blanket sync (04) | **16.56 ms (1 frame)** | 7.23 [0.11] | 8.90 | 59 (57) |
| dense | A native + sync | **16.57 ms (1 frame)** | 7.22 [0.11] | 9.73 | 59 (56) |
| dense | flushSync at dispatch only | **16.58 ms (1 frame)** | 7.51 [0.04] | 12.09 (max 38.98) | 56 (**34**) |
| churn | stock | 33.31 ms (2 frames) | 10.65 [4.83] | 17.30 | 60 (57) |
| churn | A native (01) | 33.30 ms (2 frames) | 9.89 [4.41] | 13.95 | 59 (58) |
| churn | blanket sync (04) | **16.63 ms (1 frame)** | 5.84 [0.10] | 9.00 | 59 (55) |
| churn | A native + sync | **16.62 ms (1 frame)** | 5.75 [0.10] | 8.60 | 60 (59) |
| churn | flushSync at dispatch only | **16.64 ms (1 frame)** | 6.02 [0.04] | 10.59 (max 33.41) | 58 (**35**) |

The JS-only A arm (02a + 02b) matches A native: 33.2–33.3 ms, 2 frames.

- **Every non-sync arm shows an rAF update two frames later**, with or
  without the scheduler fix: the scheduler task posted from the animation
  callback runs after that frame's traversal, so the commit waits for the
  next frame. None of their commits landed inside the dispatching frame.
- **Every sync arm shows it one frame later**, 16.6 ms sooner. All of their
  commits landed inside the frame callback that dispatched them. That frame
  is the whole difference; the 3–5 ms of commit time saved is smaller.
- **Flushing sync only at the dispatch was not cheaper.** It had the worst
  windows of the run: 34–35 fps, commit p95 up to 39 ms and display p95 up to
  79 ms in dense and churn. Blanket sync and A + sync stayed at 55–60 fps in
  every dense and churn window; one sparse A + sync window fell to 49.

## Why not just make everything sync

The obvious shortcut is to make the host config return
`DiscreteEventPriority` instead of Default (patch 04, reference only). Every
update then commits in the microtask after the code that set it. On the rAF
sheet that looks great: about 3–5 ms less commit time and, more important,
the update is on screen a frame sooner (the table above). An older alpha.17
run showed the same commit gain:

| scenario | stock commit p50 [sched] | blanket sync commit p50 [sched] |
|---|---|---|
| sparse | 4.96 [3.35] | 1.63 [0.04] |
| dense | 11.80 [4.54] | 6.75 [0.04] |
| churn | 11.86 [4.90] | 6.72 [0.04] |

(`bench/data/sheet-stock-vs-sync.jsonl`; built against alpha.17, see caveats.)

But:

- **It can be fragile under load.** In another alpha.17 run of the same sync
  build, the dense scenario fell to **43 fps with a 26.8 ms commit p95**
  (median of 9 windows; `bench/data/sheet-sync-noisy-run.jsonl`), and the
  flush-at-dispatch arm on 0.2.1 dropped to 34 fps. Rendering inside the
  frame leaves no room when the work is heavy. Blanket sync itself held up in
  the 0.2.1 run, so this is a risk, not a certainty.
- **It loses batching across ticks and time slicing.** Default updates from
  separate callbacks batch into one render; sync ones each commit. Non-
  transition renders can no longer yield to input.
- **Effect timing changes.** Passive effects of a sync commit flush
  synchronously at the end of it, not after paint.
- **It diverges from the web**, which is what people reason about.

### Full-sync tradeoff, on top of Findings 1 and 2

With the scheduler fix and event priority in place, input updates already
commit synchronously. What blanket sync would add or cost on top, from the
0.2.1 runs unless noted:

| | blanket sync on top of 01 + 03 |
|---|---|
| Tap / key updates | no change (sync arm, 04 alone, vs 01 + 03): keystroke 8.85 vs 8.75 ms, sort 12.03 vs 12.08, tap during a transition 28.80 vs 29.08 (p90 61 vs 39) |
| Pan moves | maybe faster (Continuous → Sync); not measured |
| rAF / timer / network updates | **shown one frame (16.7 ms) sooner**; commit 2.7–4.1 ms sooner on the sheet (A native + sync vs A native) |
| Time slicing of transitions | kept (40 frames during the heavy transition) |
| Time slicing of non-transition renders | lost |
| Batching across callbacks | lost |
| Passive effect timing | changes (flush at commit, not after paint) |
| Frame drops under heavy work | 0.2.1: dense and churn windows held 55–60 fps, one sparse A + sync window fell to 49; alpha.17: 43 fps / 26.8 ms p95 in one dense run; flush-at-dispatch on 0.2.1: 34 fps |
| Matches react-dom semantics | no |

Recommendation: ship 01 (or 02a + 02b) and 03; leave Default updates on the
scheduler, like the web. The one real gain left on the table is the frame for
rAF-driven updates. If that frame matters for a specific animation, flushing
that update with `flushSync` is the targeted tool, but measure it: in our
run it was the arm with the worst windows.

---

## Method

- **Release builds**, one APK per arm with its own
  application id so they install side by side.
- **One dedicated emulator** (Android 16 / API 36 Google Play image, arm64, on an Apple Silicon host), nothing else running on it.
- **Interleaved**: every repeat runs all arms back to back, and the order
  alternates between repeats, so thermal and host drift hit the arms alike.
- **Repeats**: 3. Sheet: 3 scenarios × 3 windows of 10 s per arm per repeat;
  each window also records `dumpsys gfxinfo` for the same 10 s.
- **Sheet metrics**: `commit` = rAF callback that set state → the grid's
  layout effect; `sched` = rAF → render start; `work` = render start →
  layout effect. js fps from rAF intervals, gfx fps from gfxinfo.
- **Barrier probe**: see Finding 1. Run once per launch, before the sheet.
- **Tap scene**: `adb shell input tap` / `input text`, 8 heavy transitions
  per run with column taps sent during each; times taken in JS from the
  handler's entry.

How to reproduce: [bench/README.md](bench/README.md).

---

## Patches

| file | what | status |
|---|---|---|
| `patches/01-runtime-native-postTask…patch` | `__nitroPostTask` (Android async Message; iOS `CFRunLoopPerformBlock`) + `setImmediate` | Android measured; **iOS part written but never built or run** |
| `patches/02a-runtime-setImmediate-via-timer…patch` | `setImmediate` = `setTimeout(cb, NaN)` | alternative to 01; needs 02b |
| `patches/02b-core-timer-nan-async-message…patch` | non-repeating `NaN` timer → async Message (Android) | pairs with 02a |
| `patches/03-renderer-event-priority…patch` | event-scoped update priority | built and measured as is on 0.2.1 (the `ab` arm); type-checks |
| `patches/04-renderer-blanket-sync.REFERENCE-ONLY…patch` | Default → Discrete everywhere | measured on 0.2.1 (`sync`, `a-sync`); reference only, not recommended |

01 and 02a both edit `installGlobals`; use one. 03 and 04 are alternatives.
All are in `git apply` format against the package root (`a/` and `b/`
prefixes); bun's `patchedDependencies` takes them as they are. The alpha.18
versions are in `patches/alpha.18/`.

## Caveats and what is uncertain

- **Emulator only.** No physical device. Absolute numbers will differ;
  the barrier wait is about one vsync interval, so expect it on devices too.
- **iOS not run.** The iOS half of patch 01 is written but unbuilt. iOS has no
  equivalent of the Android sync barrier, so Finding 1 may not apply there.
- **Type-checking.** The 0.2.1 renderer ships TypeScript source; the bench
  app's `tsc --noEmit` passes with patch 03 applied. The alpha.18 renderer
  patches were not type-checked.
- **The stock-vs-sync table** under "Why not just make everything sync"
  (`sheet-stock-vs-sync.jsonl`, `sheet-sync-noisy-run.jsonl`) was built
  against alpha.17 with an equivalent sync patch. `sheet-scheduler-arms.jsonl`
  is alpha.18. `sheet-0.2.1.jsonl` and `taps-0.2.1.jsonl` are 0.2.1, built
  with `bench/scripts/build_arm.sh` in a fresh `create-nitro-ui` app.
- **The display model** (frames from dispatch to display) is inferred from
  timestamps in JS and assumes the render thread finishes each frame within a
  vsync. It was not checked against a frame trace.
- **The patches in `patches/` differ from the measured bench builds** only
  where noted: the `a-native` and `ab` arms use the bench runtime patch (01
  plus a probe-only `mode` argument and a counter).
- **Four 0.2.1 APKs carried a stale native runtime.** `sync` and `flush`
  (sheet) and `stock` and `sync` (tap) were built right after an arm with
  patch 01, and the incremental native build kept `__nitroPostTask` in their
  `.so`. Their JS was unpatched (`setImmediate` was undefined in all four), so
  the scheduler used `setTimeout` as intended; the stale function only served
  the barrier probe's `nAsync`/`nFront`/`nPost` rows in the two sheet builds.
  `build_arm.sh` now drops the native build caches; a stock rebuild with it
  has no `__nitroPostTask`. The four arms were not re-measured.
- The original runs had a small fps overlay on screen; it is not included
  here.

## License

MIT, see [LICENSE](LICENSE). `bench/app/src/assets/fonts/DroidSansMono.ttf`
is Apache 2.0, see [NOTICE](NOTICE).

# React Nitro: scheduler latency and event priority on Android

Two findings about how React updates get scheduled in
[React Nitro](https://www.npmjs.com/package/react-nitro-renderer), with patches,
a benchmark app and raw data so you can check them yourself.

**All patches target the published npm packages `react-nitro-runtime`,
`react-nitro-core` and `react-nitro-renderer` at `0.0.1-alpha.18`.** Each one
applies cleanly (`git apply --check`) to the extracted npm tarballs:

| package | tarball sha1 |
|---|---|
| react-nitro-runtime@0.0.1-alpha.18 | `32aa06163aeebb5aded68eb733590699fe522495` |
| react-nitro-core@0.0.1-alpha.18 | `47a33020f3efdc2b6511deaf2d17a3b442c1b6be` |
| react-nitro-renderer@0.0.1-alpha.18 | `1d4b5ac7b4c12453eb3cfe056de05b21245c7ed2` |

Everything here was measured on an **Android emulator only**. iOS was not run.

---

## Finding 1: the scheduler's macrotask waits ~9 ms behind the frame barrier

**What happens.** `scheduler@0.28` picks its macrotask at module init:
`setImmediate` if it exists, then `MessageChannel`, then `setTimeout(0)`. React
Nitro has neither of the first two, so every scheduler task is a
`setTimeout(0)`. On Android that is `Handler.postDelayed`, a normal
(synchronous) looper message.

When a view is invalidated, `ViewRootImpl` posts a **sync barrier** on the main
looper until the next frame's traversal. Normal messages queued behind it wait;
only *asynchronous* messages pass. So a scheduler task posted right after a
view changed (the common case: an update just touched the tree) sits there
until the next vsync.

**The numbers.** Latency from post to callback, 60 samples per cell, median of
12 probe runs (4 builds × 3 repeats), ms:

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
from `resolveUpdatePriority` whenever no priority is set. React Nitro never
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
  sort (PENDING).

**Note for upstream.** Nitro defines hybrid callback properties on the class
prototype as non-configurable accessors, so the patch wraps `Tap`, `Pan` and
`LongPress` recognizer classes and **shadows the callback property on each
instance**. That works but is a workaround. The right place is the
generated binding layer, where every native → JS callback for an input event
can enter the scope once.

**The numbers.** PENDING — see the tap test below.

---

## What these fixes do NOT fix: updates driven by `requestAnimationFrame`

The benchmark's main scene is a live spreadsheet updated from a
`requestAnimationFrame` loop. There the scheduler wait ("sched", rAF → commit
start) does not move with either fix, because a task posted from inside the
frame runs after that frame's own layout and draw work, whatever the message
type. The web behaves the same way: a `setState` in `rAF` is Default and
renders in a later task.

Sheet scene, commit p50 ms [scheduler wait p50], 9 windows × 10 s per cell
(3 scenarios × 3 repeats, interleaved):

| scenario | stock | A, JS-only (02) | A, native async (01) | A, native front-of-queue |
|---|---|---|---|---|
| sparse | 4.07 [2.73] | 4.04 [2.75] | 4.06 [2.75] | 4.13 [2.81] |
| dense | 10.74 [4.20] | 10.48 [4.06] | 11.10 [4.20] | 11.06 [4.20] |
| churn | 11.01 [4.50] | 10.66 [4.25] | 10.95 [4.39] | 10.93 [4.36] |

All arms hold 60 fps (js and gfx). The differences are within run-to-run
noise. This is the expected result, recorded so nobody expects the scheduler
fix to speed up animation-driven updates.

---

## Why not just make everything sync

The obvious shortcut is to make the host config return
`DiscreteEventPriority` instead of Default (patch 04, reference only). Every
update then commits in the microtask after the code that set it. On the rAF
sheet that looks great:

| scenario | stock commit p50 [sched] | blanket sync commit p50 [sched] |
|---|---|---|
| sparse | 4.96 [3.35] | 1.63 [0.04] |
| dense | 11.80 [4.54] | 6.75 [0.04] |
| churn | 11.86 [4.90] | 6.72 [0.04] |

(`bench/data/sheet-stock-vs-sync.jsonl`; built against alpha.17, see caveats.)

But:

- **It is fragile under load.** In another run of the same sync build, the
  dense scenario fell to **43 fps with a 26.8 ms commit p95**
  (median of 9 windows; `bench/data/sheet-sync-noisy-run.jsonl`). Rendering
  inside the frame leaves no room when the work is heavy.
- **It loses batching across ticks and time slicing.** Default updates from
  separate callbacks batch into one render; sync ones each commit. Non-
  transition renders can no longer yield to input.
- **Effect timing changes.** Passive effects of a sync commit flush
  synchronously at the end of it, not after paint.
- **It diverges from the web**, which is what people reason about.

### Full-sync tradeoff, on top of Findings 1 and 2

With the scheduler fix and event priority in place, input updates already
commit synchronously. What blanket sync would add or cost on top:

| | blanket sync on top of 01 + 03 |
|---|---|
| Tap / key updates | no change (already Discrete) |
| Pan moves | maybe faster (Continuous → Sync); not measured |
| rAF / timer / network updates | commit 3.3–5.1 ms sooner on the sheet (the table above) |
| Time slicing of non-transition renders | lost |
| Batching across callbacks | lost |
| Passive effect timing | changes (flush at commit, not after paint) |
| Frame drops under heavy work | seen: 43 fps / 26.8 ms p95 in one dense run |
| Matches react-dom semantics | no |

Recommendation: ship 01 (or 02) and 03; leave Default updates on the
scheduler, like the web.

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

How to reproduce: [bench/README.md](bench/README.md).

---

## PENDING

These are measured next and will replace this section.

### PENDING: tap / keystroke latency (Finding 2 numbers)

Tap-driven scene (`TapBench.tsx`, `run_taps.py`): taps on a sort band
(state + a transition), a column band (state only), keystrokes into a filter
field, and taps during a heavy transition. Arms: stock, A, A + B, blanket
sync. Metrics: handler → commit, handler → first frame after commit,
handler → passive effect, share committed before the next frame, and whether
a transition ever rode along with the sort.

### PENDING: yield check

Heavy transition (600 components × 1 ms): does it still yield (frames during
the render, scheduler slices), and does a tap during it commit first?

### PENDING: dispatch → displayed frame on the rAF sheet

Does sync show an rAF update one frame earlier on screen, and at what fps and
p95 cost? Arms: stock, A native, blanket sync, A + sync, and a variant that
flushes sync only at the rAF dispatch.

---

## Patches

| file | what | status |
|---|---|---|
| `patches/01-runtime-native-postTask…patch` | `__nitroPostTask` (Android async Message; iOS `CFRunLoopPerformBlock`) + `setImmediate` | Android measured; **iOS part written but never built or run** |
| `patches/02a-runtime-setImmediate-via-timer…patch` | `setImmediate` = `setTimeout(cb, NaN)` | alternative to 01; needs 02b |
| `patches/02b-core-timer-nan-async-message…patch` | non-repeating `NaN` timer → async Message (Android) | pairs with 02a |
| `patches/03-renderer-event-priority…patch` | event-scoped update priority | runs in the bench app (gated there); latency numbers PENDING; this ungated copy not built against alpha.18 |
| `patches/04-renderer-blanket-sync.REFERENCE-ONLY…patch` | Default → Discrete everywhere | reference only, not recommended |

01 and 02a both edit `installGlobals`; use one. 03 and 04 are alternatives.
All are in `git apply` format against the package root (`a/` and `b/`
prefixes); bun's `patchedDependencies` takes them as they are.

## Caveats and what is uncertain

- **Emulator only.** No physical device. Absolute numbers will differ;
  the barrier wait is about one vsync interval, so expect it on devices too.
- **iOS not run.** The iOS half of patch 01 is written but unbuilt. iOS has no
  equivalent of the Android sync barrier, so Finding 1 may not apply there.
- **Renderer patches were not type-checked against alpha.18.** The code is the
  measured bench code minus its build-time gate and counters.
- **The stock-vs-sync sheet table** (`sheet-stock-vs-sync.jsonl`,
  `sheet-sync-noisy-run.jsonl`) was built against alpha.17 with an equivalent
  sync patch. The scheduler-arm table is alpha.18.
- **`bench/scripts/build_arm.sh`** is syntax-checked but has not been run end
  to end in a fresh app; the measured builds used an equivalent script in our
  app.
- The original runs had a small fps overlay on screen; it is not included
  here.

## License

MIT, see [LICENSE](LICENSE). `bench/app/src/assets/fonts/DroidSansMono.ttf`
is Apache 2.0, see [NOTICE](NOTICE).

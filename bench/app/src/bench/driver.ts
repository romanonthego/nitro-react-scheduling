import { startTransition } from 'react'
import { createFeed, SCENARIOS, type GridUpdate } from './grid'
import { REACT_IMPL } from './impl'

const WARMUP_MS = 3000
const WINDOW_MS = 10000
const WINDOWS = 3

type WindowSamples = {
  commits: number[]
  scheduling: number[]
  // First render start to layout effect: render, mutations and layout solve.
  work: number[]
  skipped: number
  intervals: number
  intervalMs: number
  prof: ProfSamples | null
}

// Host-call timing (profiling builds only; off in every result in this repo).
// A patched host config accumulates into globalThis.__benchProf when present.
type BenchProf = Record<string, number> & { wrap: (fn: (...args: unknown[]) => unknown, bucket: string) => (...args: unknown[]) => unknown }
type ProfSamples = {
  host: number[]; query: number[]; layout: number[]; core: number[]
  hostCalls: number[]; queryCalls: number[]; layoutCalls: number[]
  // Per commit, for the slowest 5% of commits by work.
  rows: { work: number; host: number; query: number; layout: number; core: number }[]
}

// Read once the framework has created its renderer (startBench runs in an effect).
let flags: { sync?: boolean; prof?: boolean } = {}
let prof: BenchProf | null = null
const PROF_KEYS = ['host', 'hostCalls', 'query', 'queryCalls', 'layout', 'layoutCalls'] as const

export function resetProf() {
  if (prof === null) return
  for (const key of PROF_KEYS) prof[key] = 0
}

export function recordProf(samples: WindowSamples, work: number) {
  const out = samples.prof
  if (prof === null || out === null) return
  const host = prof.host!, query = prof.query!, layout = prof.layout!
  const core = work - host - query - layout
  out.host.push(host); out.query.push(query); out.layout.push(layout); out.core.push(core)
  out.hostCalls.push(prof.hostCalls!); out.queryCalls.push(prof.queryCalls!); out.layoutCalls.push(prof.layoutCalls!)
  out.rows.push({ work, host, query, layout, core })
}

function newSamples(): WindowSamples {
  return {
    commits: [], scheduling: [], work: [], skipped: 0, intervals: 0, intervalMs: 0,
    prof: prof === null ? null : { host: [], query: [], layout: [], core: [], hostCalls: [], queryCalls: [], layoutCalls: [], rows: [] },
  }
}

/** Per-call cost of the timing wrapper, measured on a no-op: ns per call. */
function calibrate(): number {
  if (prof === null) return 0
  const noop = (_a?: unknown) => undefined
  const wrapped = prof.wrap(noop, 'cal')
  const n = 20000
  let best = Infinity
  for (let round = 0; round < 5; round++) {
    const t0 = performance.now()
    for (let i = 0; i < n; i++) wrapped(i)
    const t1 = performance.now()
    for (let i = 0; i < n; i++) noop(i)
    const t2 = performance.now()
    best = Math.min(best, ((t1 - t0) - (t2 - t1)) * 1e6 / n)
  }
  return best
}

const pct = (sorted: number[], q: number) => sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] ?? 0
const sortNum = (values: number[]) => values.slice().sort((a, b) => a - b)

function profFields(out: ProfSamples): string {
  const parts: string[] = []
  for (const key of ['host', 'query', 'layout', 'core'] as const) {
    const sorted = sortNum(out[key])
    parts.push(`${key}P50=${median(sorted).toFixed(3)} ${key}P95=${pct(sorted, 0.95).toFixed(3)}`)
  }
  for (const key of ['hostCalls', 'queryCalls', 'layoutCalls'] as const) {
    const sorted = sortNum(out[key])
    parts.push(`${key}P50=${median(sorted)} ${key}Max=${sorted[sorted.length - 1] ?? 0}`)
  }
  const noLayout = out.layoutCalls.filter((calls) => calls === 0).length
  const rows = out.rows.slice().sort((a, b) => b.work - a.work)
  const tail = rows.slice(0, Math.max(1, Math.ceil(rows.length * 0.05)))
  const mean = (key: 'work' | 'host' | 'query' | 'layout' | 'core') => tail.reduce((sum, row) => sum + row[key], 0) / tail.length
  parts.push(`noLayoutCommits=${noLayout}`)
  parts.push(`tailN=${tail.length} tailWork=${mean('work').toFixed(3)} tailHost=${mean('host').toFixed(3)}` +
    ` tailQuery=${mean('query').toFixed(3)} tailLayout=${mean('layout').toFixed(3)} tailCore=${mean('core').toFixed(3)}`)
  return ' ' + parts.join(' ')
}

export type SheetAction =
  | { type: 'reset' }
  | { type: 'frame'; update: GridUpdate; samples: WindowSamples | null; t0: number; tr: number | null }

export type Flight = { pending: SheetAction | null }

export const laneProbe: { set: ((value: number) => void) | null; committed: number } = { set: null, committed: 0 }

/** Logs whether a plain update and a transition commit by the next microtask. */
function probeLanes(done: () => void) {
  const set = laneProbe.set
  if (set === null) {
    console.log('[bench] lanes plain=unknown transition=unknown')
    done()
    return
  }
  set(1)
  queueMicrotask(() => {
    const plain = laneProbe.committed === 1 ? 'microtask' : 'later'
    startTransition(() => set(2))
    queueMicrotask(() => {
      const transition = laneProbe.committed === 2 ? 'microtask' : 'later'
      setTimeout(() => {
        console.log(`[bench] lanes plain=${plain} transition=${transition} transitionCommitted=${laneProbe.committed === 2}`)
        done()
      }, 100)
    })
  })
}

type Post = (callback: () => void) => unknown

/** A 1 px view the probe nudges to put a traversal (and its sync barrier) in flight. */
export const probeView: { current: { setTranslation(x: number, y: number, z: number): void } | null } = { current: null }

/**
 * Latency of a macrotask posted from three contexts: an idle timer, inside a
 * frame callback, and right after invalidating a view (a traversal is
 * scheduled, so the main looper holds a sync barrier until the next frame).
 * Posts: setTimeout(0), setTimeout(NaN) (an async looper message),
 * __nitroPostTask in each mode (0 Handler.post, 1 async Message, 2 front of
 * queue) and setImmediate when installed. Also logs which setImmediate path
 * the arm installed and how often it was called before the probe, which
 * shows whether the `scheduler` package picked it up.
 */
function probeMacrotasks(done: () => void) {
  const g = globalThis as {
    setImmediate?: Post
    __immediateCalls?: number
    __immediatePath?: string
    __nitroPostTask?: (callback: () => void, mode: number) => void
  }
  const posts: [string, Post][] = [
    ['timeout', (callback) => setTimeout(callback, 0)],
    ['timerNaN', (callback) => setTimeout(callback, NaN)],
  ]
  const native = g.__nitroPostTask
  if (typeof native === 'function') {
    posts.push(['nPost', (callback) => native(callback, 0)])
    posts.push(['nAsync', (callback) => native(callback, 1)])
    posts.push(['nFront', (callback) => native(callback, 2)])
  }
  if (typeof g.setImmediate === 'function') posts.push(['immediate', g.setImmediate])
  const before = g.__immediateCalls ?? -1
  const lines: string[] = []
  const runs: [string, string, Post][] = []
  // Interleave posts within each context so drift hits them alike.
  for (const context of ['idle', 'raf', 'barrier']) for (const [name, post] of posts) runs.push([name, context, post])
  const SAMPLES = 60
  let nudge = 0
  function run(index: number) {
    if (index === runs.length) {
      console.log(
        `[bench] macrotask setImmediate=${typeof g.setImmediate} path=${g.__immediatePath ?? 'none'} ` +
          `nativePostTask=${typeof native} probeView=${probeView.current !== null} immediateCallsBefore=${before} ${lines.join(' ')}`,
      )
      done()
      return
    }
    const [name, context, post] = runs[index]!
    const values: number[] = []
    const sample = () => {
      if (context === 'barrier') probeView.current?.setTranslation(0, (nudge = 1 - nudge) * 0.5, 0)
      const t0 = performance.now()
      post(() => {
        values.push(performance.now() - t0)
        if (values.length === SAMPLES) {
          const sorted = sortNum(values)
          lines.push(`${name}.${context}P50=${median(sorted).toFixed(3)} ${name}.${context}P90=${pct(sorted, 0.9).toFixed(3)}`)
          run(index + 1)
        } else schedule()
      })
    }
    const schedule = () => (context === 'raf' ? requestAnimationFrame(sample) : setTimeout(sample, 7))
    schedule()
  }
  run(0)
}

function median(sorted: number[]) {
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2) return sorted[middle]!
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

function logWindow(scenario: string, window: number, samples: WindowSamples) {
  const { commits, scheduling, work, skipped, intervals, intervalMs, prof: profSamples } = samples
  commits.sort((a, b) => a - b)
  scheduling.sort((a, b) => a - b)
  work.sort((a, b) => a - b)
  const frames = commits.length
  const p95 = commits[Math.ceil(frames * 0.95) - 1] ?? 0
  const mean = frames === 0 ? 0 : commits.reduce((sum, ms) => sum + ms, 0) / frames
  const jsFps = intervalMs === 0 ? 0 : Math.round(1000 * intervals / intervalMs)
  console.log(
    `[bench] window-end scenario=${scenario} window=${window} frames=${frames} skipped=${skipped}` +
    ` commitMedian=${median(commits).toFixed(3)} commitP95=${p95.toFixed(3)} commitMean=${mean.toFixed(3)}` +
    ` schedMedian=${median(scheduling).toFixed(3)} workMedian=${median(work).toFixed(3)}` +
    ` workP95=${(work[Math.ceil(frames * 0.95) - 1] ?? 0).toFixed(3)} jsFps=${jsFps}` +
    (profSamples === null ? '' : profFields(profSamples)),
  )
}

export function startBench(mode: 'run' | 'smoke', flight: Flight, dispatch: (action: SheetAction) => void) {
  let scenarioIndex = 0
  let feed = createFeed(SCENARIOS[scenarioIndex]!)
  let window = 0
  let samples: WindowSamples | null = null
  let phaseStart: number | null = null
  let previousRaf: number | null = null
  let smokeFrames = 0

  function dispatchFrame() {
    const action: SheetAction = { type: 'frame', update: feed(), samples, t0: 0, tr: null }
    flight.pending = action
    action.t0 = performance.now()
    dispatch(action)
  }

  function smokeStep() {
    if (flight.pending !== null) return true
    if (smokeFrames === 25) {
      console.log('[bench] smoke-ready')
      return false
    }
    if (smokeFrames === 20) feed = createFeed('churn')
    dispatchFrame()
    smokeFrames++
    return true
  }

  function runStep(now: number) {
    if (samples !== null && previousRaf !== null) {
      samples.intervals++
      samples.intervalMs += now - previousRaf
    }
    previousRaf = now

    // Drain the final in-flight update before reporting a window or resetting its grid.
    if (flight.pending !== null) {
      if (samples !== null) samples.skipped++
      return true
    }

    const scenario = SCENARIOS[scenarioIndex]!
    if (phaseStart === null) {
      phaseStart = now
      console.log(`[bench] warmup scenario=${scenario}`)
    } else if (now - phaseStart >= (window === 0 ? WARMUP_MS : WINDOW_MS)) {
      if (samples !== null) logWindow(scenario, window, samples)
      if (window === WINDOWS) {
        scenarioIndex++
        if (scenarioIndex === SCENARIOS.length) {
          console.log('[bench] done')
          return false
        }
        feed = createFeed(SCENARIOS[scenarioIndex]!)
        phaseStart = null
        window = 0
        samples = null
        flight.pending = { type: 'reset' }
        dispatch(flight.pending)
        return true
      }
      phaseStart = now
      window++
      samples = newSamples()
      console.log(`[bench] window-start scenario=${scenario} window=${window}`)
    }

    dispatchFrame()
    return true
  }

  function tick(now: number) {
    const running = mode === 'smoke' ? smokeStep() : runStep(now)
    if (running) raf = requestAnimationFrame(tick)
  }

  flags = (globalThis as { __nitroBenchFlags?: typeof flags }).__nitroBenchFlags ?? {}
  prof = (globalThis as { __benchProf?: BenchProf }).__benchProf ?? null
  const label = REACT_IMPL + (flags.sync === true ? '-sync' : '')
  const profOn = prof !== null && flags.prof === true
  console.log(`[bench] start impl=${label} prof=${profOn ? 1 : 0} calNs=${calibrate().toFixed(1)} flags=${JSON.stringify(flags).replace(/ /g, '')}`)
  let raf = requestAnimationFrame(() => probeLanes(() => probeMacrotasks(() => {
    raf = requestAnimationFrame(tick)
  })))
  return () => {
    cancelAnimationFrame(raf)
    flight.pending = null
  }
}

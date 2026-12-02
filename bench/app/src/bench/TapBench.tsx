// Tap-driven latency scene for the scheduling arms (scripts/bench/run_taps.py).
//
// A heavy table (ROWS x COLUMN_COUNT cells, each a View and a Text) under
// three controls driven by `adb shell input`: the left band sorts by the first
// column (every row moves), the right band hides or shows a column (every row
// re-renders), and the text field filters rows by the digits typed. Each input
// event logs one `[tap]` line, timed from the app handler's entry:
//   commit     handler entry -> the table's layout effect
//   frames     animation frames that started between the two (0: committed
//              before the next frame)
//   paint      handler entry -> the first animation frame after the commit
//   effect     handler entry -> the table's passive effect
//   trSame     a transition started in the same sort handler committed in
//              the same commit (1) or later (0); it should always be 0
//   during     1 when the event arrived while a heavy transition was rendering
//   scoped     runInEvent calls so far (B arms; 0 elsewhere)
// The third band starts a heavy transition (HEAVY_CELLS components burning
// BURN_MS each) and logs `[yield] n= ms= frames= slices=` when it commits:
// frames is animation frames that ran during the render and slices is
// setImmediate calls, so a render that yields shows both well above 1.
import { memo, startTransition, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { TapGestureRecognizer, Text, TextInput, View, useSafeAreaInsets } from 'react-nitro-renderer'
import mono from '../assets/fonts/DroidSansMono.ttf'
import { COLUMN_COUNT } from './grid'

const ROWS = 160
const CELL_WIDTH = 46
const ROW_HEIGHT = 18
const BAND_HEIGHT = 64
const INPUT_HEIGHT = 44
const GAP = 8
const TOP_PAD = 26
const HEAVY_CELLS = 600
const BURN_MS = 1

type Row = { id: number; cells: number[] }

function makeRows(): Row[] {
  let state = 987654321
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  return Array.from({ length: ROWS }, (_, id) => ({
    id,
    cells: Array.from({ length: COLUMN_COUNT }, () => 1000 + Math.floor(random() * 9000)),
  }))
}

const ALL_ROWS = makeRows()

type Pending = {
  kind: string
  t0: number
  frames: number
  committed: number | null
  paint: number | null
  trSame: number
  trExpected: number
  during: number
}

type Heavy = { t0: number; frames: number; slices: number; done: boolean }
let heavy: Heavy | null = null
let heavySeq = 0
const g = globalThis as { __immediateCalls?: number; __eventScoped?: number }

let pending: Pending | null = null
let seq = 0
const effectAt = new WeakMap<Pending, { effect: number; frames: number; rows: number }>()

// Logs once both the paint frame and the passive effect have happened.
function log(event: Pending) {
  const at = effectAt.get(event)
  if (at === undefined || event.paint === null) return
  effectAt.delete(event)
  console.log(
    `[tap] n=${++seq} kind=${event.kind} commit=${fmt(event.committed! - event.t0)} frames=${event.frames} ` +
      `effectFrames=${at.frames} paint=${fmt(event.paint - event.t0)} effect=${fmt(at.effect - event.t0)} ` +
      `trSame=${event.trSame} during=${event.during} scoped=${g.__eventScoped ?? 0} rows=${at.rows}`,
  )
}

function begin(kind: string) {
  const event: Pending = {
    kind,
    t0: performance.now(),
    frames: 0,
    committed: null,
    paint: null,
    trSame: -1,
    trExpected: -1,
    during: heavy !== null && !heavy.done ? 1 : 0,
  }
  pending = event
  const count = () => {
    if (event.committed !== null) return
    event.frames++
    requestAnimationFrame(count)
  }
  requestAnimationFrame(count)
  return event
}

const fmt = (value: number) => value.toFixed(3)

function burn(ms: number) {
  const end = performance.now() + ms
  while (performance.now() < end) {}
}

const Burn = memo(function Burn({ tick }: { tick: number }) {
  if (tick > 0) burn(BURN_MS)
  return null
})

const HeavyBlock = memo(function HeavyBlock({ tick }: { tick: number }) {
  useLayoutEffect(() => {
    const run = heavy
    if (tick === 0 || run === null || run.done) return
    run.done = true
    console.log(
      `[yield] n=${++heavySeq} ms=${fmt(performance.now() - run.t0)} frames=${run.frames} ` +
        `slices=${(g.__immediateCalls ?? 0) - run.slices}`,
    )
  }, [tick])
  return <>{Array.from({ length: HEAVY_CELLS }, (_, i) => <Burn key={i} tick={tick} />)}</>
})

const Cell = memo(function Cell({ value }: { value: number }) {
  return (
    <View layout={{ width: CELL_WIDTH, height: ROW_HEIGHT, justifyContent: 'center', borderWidth: 0.5 }} style={{ borderColor: '#1f2630' }}>
      <Text layout={{ paddingRight: 4 }} font={mono} fontSize={10} color="#c9d1d9" textAlign="end" numberOfLines={1}>
        {(value / 100).toFixed(2)}
      </Text>
    </View>
  )
})

const RowView = memo(function RowView({ row, hidden }: { row: Row; hidden: number }) {
  return (
    <View layout={{ height: ROW_HEIGHT, flexDirection: 'row', flexShrink: 0 }}>
      <View layout={{ width: 36, height: ROW_HEIGHT, justifyContent: 'center' }} style={{ background: '#161b22' }}>
        <Text font={mono} fontSize={10} color="#7d8590" textAlign="end" numberOfLines={1}>{String(row.id)}</Text>
      </View>
      {row.cells.map((value, column) => (column === hidden ? null : <Cell key={column} value={value} />))}
    </View>
  )
})

function Band({ label, color, onTap }: { label: string; color: string; onTap: () => void }) {
  const latest = useRef(onTap)
  latest.current = onTap
  const [gestures] = useState(() => () => {
    const tap = new TapGestureRecognizer()
    tap.onTap = () => latest.current()
    return [tap]
  })
  return (
    <View gestureRecognizers={gestures} layout={{ flex: 1, height: BAND_HEIGHT, justifyContent: 'center', alignItems: 'center' }} style={{ background: color }}>
      <Text color="#ffffff" fontSize={16}>{label}</Text>
    </View>
  )
}

export function TapBench() {
  const insets = useSafeAreaInsets()
  const [descending, setDescending] = useState(false)
  const [hidden, setHidden] = useState(-1)
  const [filter, setFilter] = useState('')
  const [transitionTick, setTransitionTick] = useState(0)
  const [heavyTick, setHeavyTick] = useState(0)
  const transitionRef = useRef(0)

  let rows = filter === '' ? ALL_ROWS : ALL_ROWS.filter((row) => row.cells.some((v) => String(v).includes(filter)))
  rows = [...rows].sort((a, b) => (descending ? b.cells[0]! - a.cells[0]! : a.cells[0]! - b.cells[0]!))

  transitionRef.current = transitionTick

  // The commit that applies the event's update; a sort's transition should land in a later one.
  useLayoutEffect(() => {
    const event = pending
    if (event === null || event.committed !== null) return
    event.committed = performance.now()
    if (event.kind === 'sort') event.trSame = transitionTick === event.trExpected ? 1 : 0
    requestAnimationFrame(() => {
      event.paint = performance.now()
      log(event)
    })
  }, [descending, hidden, filter])

  useEffect(() => {
    const event = pending
    if (event === null || event.committed === null) return
    pending = null
    effectAt.set(event, { effect: performance.now(), frames: event.frames, rows: rows.length })
    if (event.paint !== null) log(event)
  }, [descending, hidden, filter])

  useEffect(() => {
    const top = insets.top + TOP_PAD
    console.log(
      `[tap] ready bands=3 bandY=${top + BAND_HEIGHT / 2} inputY=${top + BAND_HEIGHT + GAP + INPUT_HEIGHT / 2} ` +
        `flags=${JSON.stringify((globalThis as any).__nitroBenchFlags)} setImmediate=${typeof (globalThis as any).setImmediate}`,
    )
  }, [insets.top])

  return (
    <View layout={{ flex: 1, paddingTop: insets.top + TOP_PAD }} style={{ background: '#0d1117' }}>
      <View layout={{ flexDirection: 'row', height: BAND_HEIGHT, flexShrink: 0 }}>
        <Band
          label="sort"
          color="#2f6fed"
          onTap={() => {
            begin('sort').trExpected = transitionRef.current + 1
            setDescending((d) => !d)
            startTransition(() => setTransitionTick((n) => n + 1))
          }}
        />
        <Band
          label="column"
          color="#8250df"
          onTap={() => {
            begin('column')
            setHidden((h) => (h === -1 ? 3 : -1))
          }}
        />
        <Band
          label="heavy"
          color="#bf3989"
          onTap={() => {
            const run: Heavy = { t0: performance.now(), frames: 0, slices: g.__immediateCalls ?? 0, done: false }
            heavy = run
            const count = () => {
              if (run.done) return
              run.frames++
              requestAnimationFrame(count)
            }
            requestAnimationFrame(count)
            console.log('[yield] start')
            startTransition(() => setHeavyTick((n) => n + 1))
          }}
        />
      </View>
      <TextInput
        layout={{ height: INPUT_HEIGHT, marginTop: GAP, flexShrink: 0 }}
        style={{ background: '#161b22' }}
        placeholder="filter"
        onTextChanged={(change) => {
          begin('type')
          setFilter(change.text)
        }}
      />
      <HeavyBlock tick={heavyTick} />
      <View layout={{ flexShrink: 0 }}>
        {rows.map((row) => <RowView key={row.id} row={row} hidden={hidden} />)}
      </View>
    </View>
  )
}

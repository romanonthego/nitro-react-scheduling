import { createContext, memo, useContext, useEffect, useLayoutEffect, useReducer, useState } from 'react'
import { Text, View } from 'nitro-ui-renderer'
import mono from '../assets/fonts/DroidSansMono.ttf'
import { laneProbe, probeView, recordPresent, recordProf, resetProf, startBench, type Flight, type SheetAction } from './driver'
import { COLUMN_COUNT, initialRows, updateRows, type Row } from './grid'
import { BENCH_MODE_DEFINE } from './impl'

export const BENCH_MODE: 'run' | 'smoke' = BENCH_MODE_DEFINE

const CELL_WIDTH = 46
const ROW_HEIGHT = 20
const HEADER_WIDTH = 40
const GRID_WIDTH = HEADER_WIDTH + CELL_WIDTH * COLUMN_COUNT
const GRID_LINE = '#1f2630'
const ACCENTS = ['#161b22', '#242d3a'] as const

type Theme = { accent: string; tick: number }
const INITIAL_THEME: Theme = { accent: ACCENTS[0], tick: 0 }
const ThemeContext = createContext<Theme>(INITIAL_THEME)

const ROW_LAYOUT = { width: GRID_WIDTH, height: ROW_HEIGHT, flexDirection: 'row', flexShrink: 0 } as const
const CELL_LAYOUT = { width: CELL_WIDTH, height: ROW_HEIGHT, justifyContent: 'center', borderWidth: 0.5 } as const
const HEADER_LAYOUT = { ...CELL_LAYOUT, width: HEADER_WIDTH }
const LABEL_LAYOUT = { paddingRight: 4 }

const FLASH_COLORS = {
  up: { background: '#17402a', text: '#7ee2a8' },
  down: { background: '#4d2027', text: '#ffa0a6' },
  flat: { background: '#0d1117', text: '#c9d1d9' },
}

const CellView = memo(function CellView({ value, prev }: { value: number; prev: number }) {
  const flash = value > prev ? 'up' : value < prev ? 'down' : 'flat'
  const { background, text } = FLASH_COLORS[flash]
  return (
    <View layout={CELL_LAYOUT} style={{ background, borderColor: GRID_LINE }}>
      <Text layout={LABEL_LAYOUT} font={mono} fontSize={10} color={text} textAlign="end" numberOfLines={1}>
        {(value / 100).toFixed(2)}
      </Text>
    </View>
  )
})

const mountedRows = new Set<number>()

const RowView = memo(function RowView({ row }: { row: Row }) {
  const { accent } = useContext(ThemeContext)
  const [history, setHistory] = useState(() => ({ row, previous: row.cells }))
  let previous = history.previous
  if (history.row !== row) {
    // Keep the last price movement for untouched cells so their memoized props stay stable.
    previous = row.cells.map((value, column) =>
      value === history.row.cells[column] ? history.previous[column]! : history.row.cells[column]!,
    )
    setHistory({ row, previous })
  }

  useEffect(() => {
    mountedRows.add(row.id)
    return () => {
      mountedRows.delete(row.id)
    }
  }, [row.id])

  return (
    <View layout={ROW_LAYOUT}>
      <View layout={HEADER_LAYOUT} style={{ background: accent, borderColor: GRID_LINE }}>
        <Text layout={LABEL_LAYOUT} font={mono} fontSize={10} color="#7d8590" textAlign="end" numberOfLines={1}>
          {String(row.id)}
        </Text>
      </View>
      {row.cells.map((value, column) => <CellView key={column} value={value} prev={previous[column]!} />)}
    </View>
  )
})

// Lane probe: lets the driver check whether a plain update and a transition
// commit by the next microtask (sync lane) or later (scheduler lanes).
function LaneProbe() {
  const [value, setValue] = useState(0)
  laneProbe.set = setValue
  useLayoutEffect(() => {
    laneProbe.committed = value
  }, [value])
  return null
}

type SheetState = {
  rows: Row[]
  frame: number
  generation: number
  theme: Theme
  action: SheetAction | null
}

function freshSheet(generation: number, action: SheetAction | null): SheetState {
  return { rows: initialRows(), frame: 0, generation, theme: INITIAL_THEME, action }
}

function reduceSheet(state: SheetState, action: SheetAction): SheetState {
  if (action.type === 'reset') return freshSheet(state.generation + 1, action)

  const frame = state.frame + 1
  const tick = state.theme.tick + 1
  return {
    rows: updateRows(state.rows, action.update),
    frame,
    generation: state.generation,
    theme: frame % 30 === 0 ? { accent: ACCENTS[tick % ACCENTS.length]!, tick } : state.theme,
    action,
  }
}

function Sheet() {
  const tr = performance.now()
  const [{ rows, generation, theme, action }, dispatch] = useReducer(reduceSheet, undefined, () => freshSheet(0, null))
  const [flight] = useState<Flight>(() => ({ pending: null }))

  // Retain the first render attempt even if React restarts it before committing.
  if (action?.type === 'frame' && action === flight.pending && action.tr === null) {
    action.tr = tr
    resetProf()
  }

  useLayoutEffect(() => {
    const t1 = performance.now()
    if (action === null || action !== flight.pending) return
    if (action.type === 'frame' && action.samples !== null && action.tr !== null) {
      action.samples.commits.push(t1 - action.t0)
      action.samples.scheduling.push(action.tr - action.t0)
      action.samples.work.push(t1 - action.tr)
      recordProf(action.samples, t1 - action.tr)
      recordPresent(action)
    }
    flight.pending = null
  }, [action, flight])

  useEffect(() => startBench(BENCH_MODE, flight, dispatch), [dispatch, flight])

  return (
    <ThemeContext.Provider value={theme}>
      <LaneProbe />
      <View ref={(view) => { probeView.current = view }} layout={{ width: 1, height: 1, flexShrink: 0 }} />
      <View key={generation} layout={{ width: GRID_WIDTH, flexShrink: 0 }}>
        {rows.map((row) => <RowView key={row.id} row={row} />)}
      </View>
    </ThemeContext.Provider>
  )
}

export { Sheet as LiveSheetBench }

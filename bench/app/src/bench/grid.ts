export const COLUMN_COUNT = 8
export const ROW_COUNT = 36
export const SCENARIOS = ['sparse', 'dense', 'churn'] as const

export type Row = { id: number; cells: number[] }
type Scenario = (typeof SCENARIOS)[number]

export type GridUpdate =
  | { type: 'prices'; deltas: (number[] | undefined)[] }
  | { type: 'churn'; removed: Set<number>; inserted: { index: number; row: Row }[] }

const SEED = 12345
const SPARSE_CELLS = Math.round(ROW_COUNT * COLUMN_COUNT * 0.05)
const CHURN_ROWS = 3

function seeded() {
  let state = SEED
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function makeRow(id: number, random: () => number): Row {
  return { id, cells: Array.from({ length: COLUMN_COUNT }, () => 1000 + Math.floor(random() * 9000)) }
}

export function initialRows() {
  const random = seeded()
  return Array.from({ length: ROW_COUNT }, (_, id) => makeRow(id, random))
}

function pickDistinct(random: () => number, size: number, count: number) {
  const indices = new Set<number>()
  while (indices.size < count) indices.add(Math.floor(random() * size))
  return indices
}

const STEPS = [-3, -2, -1, 1, 2, 3] as const

export function createFeed(scenario: Scenario): () => GridUpdate {
  const random = seeded()
  const priceStep = () => STEPS[Math.floor(random() * STEPS.length)]!

  if (scenario === 'sparse') {
    return () => {
      const deltas: (number[] | undefined)[] = []
      for (const cell of pickDistinct(random, ROW_COUNT * COLUMN_COUNT, SPARSE_CELLS)) {
        const row = (deltas[Math.floor(cell / COLUMN_COUNT)] ??= [])
        row[cell % COLUMN_COUNT] = priceStep()
      }
      return { type: 'prices', deltas }
    }
  }

  if (scenario === 'dense') {
    return () => ({
      type: 'prices',
      deltas: Array.from({ length: ROW_COUNT }, () => Array.from({ length: COLUMN_COUNT }, priceStep)),
    })
  }

  let nextId = ROW_COUNT
  return () => ({
    type: 'churn',
    removed: pickDistinct(random, ROW_COUNT, CHURN_ROWS),
    inserted: Array.from({ length: CHURN_ROWS }, (_, offset) => ({
      index: Math.floor(random() * (ROW_COUNT - CHURN_ROWS + offset + 1)),
      row: makeRow(nextId++, random),
    })),
  })
}

export function updateRows(rows: Row[], update: GridUpdate): Row[] {
  if (update.type === 'churn') {
    const next = rows.filter((_, index) => !update.removed.has(index))
    for (const { index, row } of update.inserted) next.splice(index, 0, row)
    return next
  }

  return rows.map((row, index) => {
    const deltas = update.deltas[index]
    if (deltas === undefined) return row
    return { id: row.id, cells: row.cells.map((value, column) => value + (deltas[column] ?? 0)) }
  })
}

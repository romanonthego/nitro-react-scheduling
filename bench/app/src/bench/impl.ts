// The arm is chosen by which patches are applied (see bench/README.md), not
// by a define. The sheet scene runs the measured windows; set
// BENCH_MODE_DEFINE to 'smoke' for a 25-frame smoke run.
export const REACT_IMPL: string = 'react'
export const BENCH_MODE_DEFINE: 'run' | 'smoke' = 'run'

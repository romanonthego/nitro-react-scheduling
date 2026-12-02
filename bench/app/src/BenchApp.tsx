// Mount one scene as the app root: LiveSheetBench for run_matrix.py,
// TapBench for run_taps.py.
import { View, useSafeAreaInsets } from 'react-nitro-renderer'
import { LiveSheetBench } from './bench/LiveSheetBench'
import { TapBench } from './bench/TapBench'

const SCENE: 'sheet' | 'tap' = 'sheet'

export function BenchApp() {
  const insets = useSafeAreaInsets()
  if (SCENE === 'tap') return <TapBench />
  return (
    <View layout={{ flex: 1, paddingTop: insets.top + 26 }} style={{ background: '#0d1117' }}>
      <LiveSheetBench />
    </View>
  )
}

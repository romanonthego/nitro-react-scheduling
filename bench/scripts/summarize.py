#!/usr/bin/env python3
"""Summarizes run_matrix.py output: per scenario, arm and timing mode, the
median of the per-window values across all windows and repeats, with min-max
spread. Builds with host-call timing (prof=1) also get the render-work split.

Usage: summarize.py results.jsonl [more.jsonl ...]
"""
import json
import statistics
import sys
from collections import defaultdict

METRICS = ['commitMedian', 'commitP95', 'schedMedian', 'workMedian', 'workP95', 'jsFps', 'gfxFps', 'skipped']
SPLIT = ['workMedian', 'workP95', 'coreP50', 'coreP95', 'hostP50', 'hostP95', 'queryP50', 'queryP95',
         'layoutP50', 'layoutP95', 'hostCallsP50', 'queryCallsP50', 'noLayoutCommits']
# Dispatch -> presenting vsync (estimate; see frameClock in driver.ts).
DISPLAY = ['displayMedian', 'displayP95', 'displayFramesMedian', 'inFrameShare', 'commitP95', 'jsFps', 'gfxFps']
TAIL = ['tailWork', 'tailCore', 'tailHost', 'tailQuery', 'tailLayout']
SCENARIOS = ['sparse', 'dense', 'churn']


def cell(rows, metric):
    values = [r[metric] for r in rows if r.get(metric) is not None and r[metric] == r[metric]]
    if not values:
        return '–'
    return f'{statistics.median(values):.2f} ({min(values):.2f}–{max(values):.2f})'


def table(groups, metrics, prof_only=False):
    print('| scenario | arm | prof | windows | ' + ' | '.join(metrics) + ' |')
    print('|' + '---|' * (4 + len(metrics)))
    for scenario in SCENARIOS:
        for impl, prof in sorted({(i, p) for s, i, p in groups if s == scenario}):
            if prof_only and not prof:
                continue
            rows = groups[(scenario, impl, prof)]
            print(f'| {scenario} | {impl} | {prof} | {len(rows)} | ' + ' | '.join(cell(rows, m) for m in metrics) + ' |')


def main(paths):
    groups = defaultdict(list)
    cal = defaultdict(list)
    probes = defaultdict(list)
    for path in paths:
        for line in open(path):
            record = json.loads(line)
            if not record.get('foreground', True):
                continue
            if record['scenario'] == 'probe':
                probes[record.get('arm', record['impl'])].append(record)
                continue
            if 'inFrame' in record and record.get('frames'):
                record['inFrameShare'] = record['inFrame'] / record['frames']
            prof = int(record.get('prof', 0))
            groups[(record['scenario'], record.get('arm', record['impl']), prof)].append(record)
            if prof:
                cal[record.get('arm', record['impl'])].append(record.get('calNs'))
    table(groups, METRICS)
    if any('displayMedian' in r for rows in groups.values() for r in rows):
        print()
        table(groups, DISPLAY)
    for arm, records in sorted(probes.items()):
        keys = sorted(k for k in records[0] if '.' in k)
        print(f"macrotask {arm}: setImmediate={records[0].get('setImmediate')} immediateCallsBefore=" +
              ','.join(str(int(r.get('immediateCallsBefore', -1))) for r in records) + ' ' +
              ' '.join(f"{k}={statistics.median(r[k] for r in records if k in r):.2f}" for k in keys))
    if any(p for _, _, p in groups):
        print()
        table(groups, SPLIT, prof_only=True)
        print()
        table(groups, TAIL, prof_only=True)
        print()
        for impl, values in sorted(cal.items()):
            values = [v for v in values if v == v]
            if values:
                print(f'wrapper cost {impl}: {statistics.median(values):.0f} ns/call (median of {len(values)} windows)')


if __name__ == '__main__':
    main(sys.argv[1:])

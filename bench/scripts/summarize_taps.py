#!/usr/bin/env python3
"""Summarizes run_taps.py output per arm and event kind: median and p90 of
handler -> commit, handler -> first frame after the commit (paint) and
handler -> passive effect, the share of events committed before the next
animation frame, and whether a transition ever rode along with a sort.
Column taps that arrived during a heavy transition are their own group
(column-during), and the heavy transitions get a second table: render time,
animation frames that ran during it and scheduler slices (setImmediate calls).
The first --warmup events of each kind in each run are dropped (one for the
heavy transitions).

Usage: summarize_taps.py taps.jsonl [--warmup 2]
"""
import argparse
import json
import statistics
from collections import defaultdict


def pct(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, int(q * len(values)))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('paths', nargs='+')
    parser.add_argument('--warmup', type=int, default=2)
    args = parser.parse_args()
    groups = defaultdict(list)
    yields = defaultdict(list)
    seen = defaultdict(int)
    for path in args.paths:
        for line in open(path):
            r = json.loads(line)
            kind = r['kind'] + ('-during' if r.get('during') == 1 else '')
            key = (r['arm'], r['repeat'], kind)
            seen[key] += 1
            if kind == 'yield':
                if seen[key] > 1:
                    yields[r['arm']].append(r)
            elif seen[key] > (args.warmup if kind != 'column-during' else 1):
                groups[(kind, r['arm'])].append(r)
    print('| event | arm | n | commit p50 | commit p90 | paint p50 | paint p90 | effect p50 | before next frame | transition rode along |')
    print('|---|---|---|---|---|---|---|---|---|---|')
    for kind, arm in sorted(groups):
        rows = groups[(kind, arm)]
        def col(name):
            return [r[name] for r in rows]
        same = [r['trSame'] for r in rows if r.get('trSame', -1) >= 0]
        print(f"| {kind} | {arm} | {len(rows)} | {statistics.median(col('commit')):.2f} | {pct(col('commit'), 0.9):.2f} | "
              f"{statistics.median(col('paint')):.2f} | {pct(col('paint'), 0.9):.2f} | {statistics.median(col('effect')):.2f} | "
              f"{sum(1 for r in rows if r['frames'] == 0) / len(rows):.0%} | "
              f"{(str(int(sum(same))) + '/' + str(len(same))) if same else '–'} |")
    if yields:
        print()
        print('| arm | n | render ms p50 | frames during p50 | min frames | slices p50 |')
        print('|---|---|---|---|---|---|')
        for arm in sorted(yields):
            rows = yields[arm]
            print(f"| {arm} | {len(rows)} | {statistics.median(r['ms'] for r in rows):.0f} | "
                  f"{statistics.median(r['frames'] for r in rows):.0f} | {min(r['frames'] for r in rows):.0f} | "
                  f"{statistics.median(r['slices'] for r in rows):.0f} |")


if __name__ == '__main__':
    main()

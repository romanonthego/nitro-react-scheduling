#!/usr/bin/env python3
"""Runs the Live sheet benchmark on a device for several app builds and repeats.

Each run force-stops the app, clears logcat, launches it and follows the
`[bench]` log lines. At every `window-start` it resets gfxinfo, and at every
`window-end` it dumps gfxinfo, so the native frame count covers the same
10 s window as the JS commit timings. Results go to one JSON line per window.

Usage: run_matrix.py --out results.jsonl --repeats 3 com.example.bench.stock.off com.example.bench.anative.off
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

SERIAL = os.environ.get('ANDROID_SERIAL', 'emulator-5580')
BENCH = re.compile(r'\[bench\] (.*)$')
TOTAL_FRAMES = re.compile(r'Total frames rendered: (\d+)')
JANKY = re.compile(r'Janky frames: (\d+)')
P50 = re.compile(r'^50th percentile: (\d+)ms', re.M)
P90 = re.compile(r'^90th percentile: (\d+)ms', re.M)


def adb(*args, check=True):
    return subprocess.run(['adb', '-s', SERIAL, *args], capture_output=True, text=True, check=check).stdout


def launcher(package):
    out = adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', package).strip().splitlines()
    return out[-1]


def fields(text):
    return dict(part.split('=', 1) for part in text.split() if '=' in part)


def gfx(package):
    out = adb('shell', 'dumpsys', 'gfxinfo', package)
    def grab(pattern):
        match = pattern.search(out)
        return int(match.group(1)) if match else None
    return {'frames': grab(TOTAL_FRAMES), 'janky': grab(JANKY), 'p50': grab(P50), 'p90': grab(P90)}


def run_once(package, repeat, out, timeout_s):
    adb('shell', 'am', 'force-stop', package)
    adb('logcat', '-c')
    time.sleep(1)
    activity = launcher(package)
    logcat = subprocess.Popen(['adb', '-s', SERIAL, 'logcat', '-v', 'brief'], stdout=subprocess.PIPE, text=True)
    adb('shell', 'am', 'start', '-W', '-n', activity)
    impl = None
    start = {}
    started = {}
    deadline = time.time() + timeout_s
    try:
        for line in logcat.stdout:
            if time.time() > deadline:
                raise RuntimeError(f'{package} repeat {repeat}: timed out')
            match = BENCH.search(line)
            if not match:
                continue
            event = match.group(1).strip()
            kind, _, rest = event.partition(' ')
            data = fields(rest)
            if kind == 'start':
                impl = data.get('impl')
                start = data
                print(f'  {package}: {rest}', flush=True)
            elif kind == 'macrotask':
                # Macrotask latency probe: one record per run, scenario 'probe'.
                record = {'package': package, 'impl': impl, 'repeat': repeat, 'scenario': 'probe',
                          'arm': package.split('.')[3] if package.startswith('com.example.bench.') else impl}
                for key, value in data.items():
                    try:
                        record[key] = float(value)
                    except ValueError:
                        record[key] = value
                out.write(json.dumps(record) + '\n')
                out.flush()
                print(f'  probe: {rest}', flush=True)
            elif kind == 'window-start':
                adb('shell', 'dumpsys', 'gfxinfo', package, 'reset')
                started[(data['scenario'], data['window'])] = time.monotonic()
            elif kind == 'window-end':
                elapsed = time.monotonic() - started.pop((data['scenario'], data['window']))
                native = gfx(package)
                top = adb('shell', 'dumpsys', 'activity', 'activities')
                resumed = next((l for l in top.splitlines() if 'topResumedActivity' in l), '')
                record = {
                    'package': package, 'impl': impl, 'arm': package.split('.')[3] if package.startswith('com.example.bench.') else impl, 'repeat': repeat,
                    'scenario': data['scenario'], 'window': int(data['window']),
                    'frames': int(data['frames']), 'skipped': int(data['skipped']),
                    'commitMedian': float(data['commitMedian']), 'commitP95': float(data['commitP95']),
                    'commitMean': float(data['commitMean']), 'schedMedian': float(data['schedMedian']),
                    'workMedian': float(data.get('workMedian', 'nan')), 'workP95': float(data.get('workP95', 'nan')),
                    'jsFps': int(data['jsFps']),
                    'gfxFrames': native['frames'], 'gfxJanky': native['janky'],
                    'gfxP50': native['p50'], 'gfxP90': native['p90'], 'gfxSeconds': round(elapsed, 3),
                    'gfxFps': round(native['frames'] / elapsed, 2) if native['frames'] is not None else None,
                    # Another app in front invalidates the window; summarize.py drops it.
                    'foreground': package + '/' in resumed,
                    'prof': int(start.get('prof', '0')), 'calNs': float(start.get('calNs', 'nan')),
                }
                # Host-call split (prof builds): every other numeric field of the line.
                for key, value in data.items():
                    if key not in record and key not in ('scenario', 'window'):
                        try:
                            record[key] = float(value)
                        except ValueError:
                            pass
                out.write(json.dumps(record) + '\n')
                out.flush()
                print(f"  {record['scenario']} w{record['window']}: commit p50 {record['commitMedian']} ms,"
                      f" jsFps {record['jsFps']}, gfxFps {record['gfxFps']}", flush=True)
            elif kind == 'done':
                return
    finally:
        logcat.kill()
        adb('shell', 'am', 'force-stop', package, check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--timeout', type=int, default=240)
    parser.add_argument('--first-repeat', type=int, default=1, help='label of the first repeat, to append to an earlier run')
    parser.add_argument('packages', nargs='+')
    args = parser.parse_args()
    with open(args.out, 'a') as out:
        for repeat in range(args.first_repeat, args.first_repeat + args.repeats):
            # Alternate the order so neither build always runs on a warmer device.
            order = args.packages if repeat % 2 else list(reversed(args.packages))
            for package in order:
                print(f'repeat {repeat}: {package}', flush=True)
                run_once(package, repeat, out, args.timeout)
                time.sleep(5)


if __name__ == '__main__':
    sys.exit(main())

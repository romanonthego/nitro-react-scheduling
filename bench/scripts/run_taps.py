#!/usr/bin/env python3
"""Drives the tap-latency scene (NITRO_BENCH_MODE=tap builds) with adb input.

Each run force-stops the app, launches it, waits for `[tap] ready`, then sends
--events taps on the sort band and the column band (alternating) and
--events keystrokes into the filter field ('7', then delete, alternating),
waiting for the app's `[tap] n=...` line after each one. Then --heavy times it
taps the heavy band (a long transition render), taps the column band as soon
as `[yield] start` shows, and records the column tap (during=1) and the
`[yield]` line (kind=yield). Every line becomes a JSON record. Builds run
interleaved, alternating order per repeat.

Usage: run_taps.py --out taps.jsonl --repeats 3 com.example.bench.react.tap com.example.bench.reacta.tap
"""
import argparse
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time

SERIAL = os.environ.get('ANDROID_SERIAL', 'emulator-5580')
TAP = re.compile(r'\[(tap|yield)\] (.*)$')


def adb(*args, check=True):
    return subprocess.run(['adb', '-s', SERIAL, *args], capture_output=True, text=True, check=check).stdout


def fields(text):
    return dict(part.split('=', 1) for part in text.split() if '=' in part)


def screen():
    width = int(re.search(r'(\d+)x(\d+)', adb('shell', 'wm', 'size').splitlines()[-1]).group(1))
    density = int(re.search(r'(\d+)', adb('shell', 'wm', 'density').splitlines()[-1]).group(1)) / 160
    return width, density


def run_once(package, repeat, out, events, gap, heavy):
    adb('shell', 'am', 'force-stop', package)
    adb('logcat', '-c')
    time.sleep(1)
    activity = adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', package).strip().splitlines()[-1]
    logcat = subprocess.Popen(['adb', '-s', SERIAL, 'logcat', '-v', 'brief'], stdout=subprocess.PIPE, text=True)
    lines = queue.Queue()
    threading.Thread(target=lambda: [lines.put((m.group(1), m.group(2).strip())) for l in logcat.stdout if (m := TAP.search(l))],
                     daemon=True).start()
    arm = package.split('.')[3]
    width, density = screen()
    misses = 0
    try:
        adb('shell', 'am', 'start', '-W', '-n', activity)
        tag, ready = lines.get(timeout=60)
        while not (tag == 'tap' and ready.startswith('ready')):
            tag, ready = lines.get(timeout=60)
        # The scene logs `ready` again when the safe-area inset changes; with
        # sync updates the first line can come before the inset is known, so
        # let it settle and use the last one.
        settle = time.time() + 2
        while time.time() < settle:
            try:
                tag, text = lines.get(timeout=max(0.01, settle - time.time()))
            except queue.Empty:
                break
            if tag == 'tap' and text.startswith('ready'):
                ready = text
        info = fields(ready)
        print(f'  {package}: {ready}', flush=True)
        band_y = round(float(info['bandY']) * density)
        input_y = round(float(info['inputY']) * density)

        def wait(tag, prefix, timeout):
            # Only lines with the expected tag and prefix count (an IME can log a stray `ready`).
            deadline = time.time() + timeout
            while True:
                try:
                    got, text = lines.get(timeout=max(0.01, deadline - time.time()))
                except queue.Empty:
                    return None
                if got == tag and text.startswith(prefix):
                    return text

        def record(kind, line):
            data = fields(line)
            rec = {'package': package, 'arm': arm, 'repeat': repeat, 'sent': kind}
            for key, value in data.items():
                try:
                    rec[key] = float(value)
                except ValueError:
                    rec[key] = value
            if kind == 'yield':
                rec['kind'] = 'yield'
            out.write(json.dumps(rec) + '\n')
            out.flush()

        def send(kind, command):
            nonlocal misses
            command()
            line = wait('tap', 'n=', 3)
            if line is None:
                misses += 1
                print(f'  {kind}: no [tap] line', flush=True)
                return
            record(kind, line)
            time.sleep(gap)

        for i in range(events * 2):
            x = width // 6 if i % 2 == 0 else width // 2
            send('sort' if i % 2 == 0 else 'column', lambda: adb('shell', 'input', 'tap', str(x), str(band_y)))
        adb('shell', 'input', 'tap', str(width // 2), str(input_y))
        time.sleep(2)
        while not lines.empty():
            lines.get()
        for i in range(events):
            if i % 2 == 0:
                send('type', lambda: adb('shell', 'input', 'text', '7'))
            else:
                send('type', lambda: adb('shell', 'input', 'keyevent', '67'))
        # Heavy transitions with a column tap arriving mid-render.
        adb('shell', 'input', 'keyevent', '111')  # escape: close the IME
        time.sleep(1)
        for _ in range(heavy):
            adb('shell', 'input', 'tap', str(width * 5 // 6), str(band_y))
            if wait('yield', 'start', 3) is None:
                misses += 1
                print('  heavy: no [yield] start', flush=True)
                continue
            adb('shell', 'input', 'tap', str(width // 2), str(band_y))
            got = {}
            deadline = time.time() + 10
            while len(got) < 2 and time.time() < deadline:
                try:
                    tag, text = lines.get(timeout=0.5)
                except queue.Empty:
                    continue
                if tag == 'yield' and text.startswith('n='):
                    got['yield'] = text
                elif tag == 'tap' and text.startswith('n='):
                    got['column'] = text
            for kind, text in got.items():
                record(kind, text)
            if len(got) < 2:
                misses += 1
                print(f'  heavy: got only {sorted(got)}', flush=True)
            time.sleep(gap * 2)
        print(f'  done, {misses} missed', flush=True)
    finally:
        logcat.kill()
        adb('shell', 'am', 'force-stop', package, check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--repeats', type=int, default=3)
    parser.add_argument('--events', type=int, default=24, help='taps per band and keystrokes per run')
    parser.add_argument('--gap', type=float, default=0.5, help='seconds between events after each logged one')
    parser.add_argument('--heavy', type=int, default=8, help='heavy transitions per run')
    parser.add_argument('packages', nargs='+')
    args = parser.parse_args()
    with open(args.out, 'a') as out:
        for repeat in range(1, args.repeats + 1):
            order = args.packages if repeat % 2 else list(reversed(args.packages))
            for package in order:
                print(f'repeat {repeat}: {package}', flush=True)
                run_once(package, repeat, out, args.events, args.gap, args.heavy)
                time.sleep(3)


if __name__ == '__main__':
    sys.exit(main())

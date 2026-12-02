#!/usr/bin/env bash
# build_arm.sh <app-dir> <arm> [sheet|tap]: builds one release APK of a
# create-react-nitro app (with bench/app/src copied in) for one arm, by
# pointing package.json "patchedDependencies" at that arm's patches.
#
#   stock      no scheduling patches
#   a-js       02a + 02b: setImmediate on setTimeout(NaN), an async looper message
#   a-native   runtime bench patch: patch 01 (__nitroPostTask, async Message)
#              plus a mode argument for the probe and a setImmediate counter
#   ab         a-native + 03 (event-scoped update priority)
#   sync       04 (blanket sync, reference only)
#
# The app's android/app/build.gradle.kts must read the application id from
# the environment so arms install side by side:
#   applicationId = System.getenv("BENCH_APP_ID") ?: "<your default id>"
# Output: <app-dir>/bench-apks/<arm>-<scene>.apk, id com.example.bench.<arm>.<off|tap>
set -euo pipefail
app=$(cd "$1" && pwd); arm=$2; scene=${3:-sheet}
repo=$(cd "$(dirname "$0")/../.." && pwd)
v=0.0.1-alpha.18
case $arm in
  stock)    set -- ;;
  a-js)     set -- "react-nitro-runtime@$v=$repo/patches/02a-runtime-setImmediate-via-timer.react-nitro-runtime@$v.patch" \
                   "react-nitro-core@$v=$repo/patches/02b-core-timer-nan-async-message.react-nitro-core@$v.patch" ;;
  a-native) set -- "react-nitro-runtime@$v=$repo/bench/patches/react-nitro-runtime@$v.bench.patch" ;;
  ab)       set -- "react-nitro-runtime@$v=$repo/bench/patches/react-nitro-runtime@$v.bench.patch" \
                   "react-nitro-renderer@$v=$repo/patches/03-renderer-event-priority.react-nitro-renderer@$v.patch" ;;
  sync)     set -- "react-nitro-renderer@$v=$repo/patches/04-renderer-blanket-sync.REFERENCE-ONLY.react-nitro-renderer@$v.patch" ;;
  *) echo "unknown arm $arm" >&2; exit 2 ;;
esac
mkdir -p "$app/patches"
python3 - "$app" "$@" <<'PY'
import json, os, shutil, sys
app, entries = sys.argv[1], sys.argv[2:]
path = os.path.join(app, 'package.json')
pkg = json.load(open(path))
deps = {k: v for k, v in pkg.get('patchedDependencies', {}).items() if not k.startswith('react-nitro-')}
for entry in entries:
    key, src = entry.split('=', 1)
    dst = os.path.join('patches', key + '.patch')
    shutil.copyfile(src, os.path.join(app, dst))
    deps[key] = dst
pkg['patchedDependencies'] = deps
json.dump(pkg, open(path, 'w'), indent=2)
open(path, 'a').write('\n')
PY
cd "$app"
bun install
suffix=$([ "$scene" = tap ] && echo tap || echo off)
export BENCH_APP_ID=com.example.bench.${arm//-/}.$suffix
mkdir -p bench-apks
(cd android && ./gradlew -q :app:assembleRelease)
cp android/app/build/outputs/apk/release/app-release.apk "bench-apks/$arm-$scene.apk"
echo "bench-apks/$arm-$scene.apk ($BENCH_APP_ID)"

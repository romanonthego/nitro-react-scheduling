#!/usr/bin/env bash
# build_arm.sh <app-dir> <arm> [sheet|tap]: builds one release APK of a
# create-nitro-ui app (with bench/app/src copied in) for one arm, by
# pointing package.json "patchedDependencies" at that arm's patches. The
# scene is set by rewriting the SCENE constant in src/BenchApp.tsx.
#
#   stock      no scheduling patches
#   a-js       02a + 02b: setImmediate on setTimeout(NaN), an async looper message
#   a-native   runtime bench patch: patch 01 (__nitroPostTask, async Message)
#              plus a mode argument for the probe and a setImmediate counter
#   ab         a-native + 03 (event-scoped update priority)
#   sync       04 (blanket sync, reference only)
#   a-sync     a-native + 04
#   flush      bench-only renderer patch that exposes flushSync; the sheet
#              driver then wraps its rAF dispatch in it (sync at the dispatch
#              only, everything else stays Default)
#
# The app's android/app/build.gradle.kts must read the application id from
# the environment so arms install side by side:
#   applicationId = System.getenv("BENCH_APP_ID") ?: "<your default id>"
# Output: <app-dir>/bench-apks/<arm>-<scene>.apk, id com.example.bench.<arm>.<off|tap>
set -euo pipefail
app=$(cd "$1" && pwd); arm=$2; scene=${3:-sheet}
repo=$(cd "$(dirname "$0")/../.." && pwd)
v=0.2.1
case $arm in
  stock)    set -- ;;
  a-js)     set -- "nitro-ui-runtime@$v=$repo/patches/02a-runtime-setImmediate-via-timer.nitro-ui-runtime@$v.patch" \
                   "nitro-ui-core@$v=$repo/patches/02b-core-timer-nan-async-message.nitro-ui-core@$v.patch" ;;
  a-native) set -- "nitro-ui-runtime@$v=$repo/bench/patches/nitro-ui-runtime@$v.bench.patch" ;;
  ab)       set -- "nitro-ui-runtime@$v=$repo/bench/patches/nitro-ui-runtime@$v.bench.patch" \
                   "nitro-ui-renderer@$v=$repo/patches/03-renderer-event-priority.nitro-ui-renderer@$v.patch" ;;
  sync)     set -- "nitro-ui-renderer@$v=$repo/patches/04-renderer-blanket-sync.REFERENCE-ONLY.nitro-ui-renderer@$v.patch" ;;
  a-sync)   set -- "nitro-ui-runtime@$v=$repo/bench/patches/nitro-ui-runtime@$v.bench.patch" \
                   "nitro-ui-renderer@$v=$repo/patches/04-renderer-blanket-sync.REFERENCE-ONLY.nitro-ui-renderer@$v.patch" ;;
  flush)    set -- "nitro-ui-renderer@$v=$repo/bench/patches/nitro-ui-renderer@$v.bench-flushsync.patch" ;;
  *) echo "unknown arm $arm" >&2; exit 2 ;;
esac
mkdir -p "$app/patches"
python3 - "$app" "$@" <<'PY'
import json, os, shutil, sys
app, entries = sys.argv[1], sys.argv[2:]
path = os.path.join(app, 'package.json')
pkg = json.load(open(path))
deps = {k: v for k, v in pkg.get('patchedDependencies', {}).items() if not k.startswith('nitro-ui-')}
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
sed -i.bak -E "s/^const SCENE: 'sheet' \| 'tap' = '[a-z]+'/const SCENE: 'sheet' | 'tap' = '$scene'/" src/BenchApp.tsx && rm -f src/BenchApp.tsx.bak
grep -q "^const SCENE: 'sheet' | 'tap' = '$scene'" src/BenchApp.tsx || { echo "could not set SCENE in src/BenchApp.tsx" >&2; exit 1; }
bun install
# The framework bytecode is generated from node_modules; drop it so a patch change is never served from cache.
rm -rf .nitro/android/runtime-build/generated/nitroUI
# bun restores unpatched files with their old mtimes, so an incremental native
# build can keep the previous arm's runtime. Drop the native build caches too.
rm -rf .nitro/android/runtime-build/intermediates/cxx .nitro/android/cxx
echo "patch markers: native-postTask=$(grep -c __nitroPostTask node_modules/nitro-ui-runtime/Sources/NitroUIRuntimeCxx/*.cpp 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')" \
  "benchFlushSync=$(grep -rl __benchFlushSync node_modules/nitro-ui-renderer/src 2>/dev/null | wc -l | tr -d ' ')"
suffix=$([ "$scene" = tap ] && echo tap || echo off)
export BENCH_APP_ID=com.example.bench.${arm//-/}.$suffix
mkdir -p bench-apks
(cd android && ./gradlew -q :app:assembleRelease)
cp android/app/build/outputs/apk/release/app-release.apk "bench-apks/$arm-$scene.apk"
echo "bench-apks/$arm-$scene.apk ($BENCH_APP_ID)"

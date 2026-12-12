#!/bin/sh
# Keep all compiler/build caches inside this app; no global cache rewrite.
set -eu
cd "$(dirname "$0")/.."
export CLANG_MODULE_CACHE_PATH="$PWD/.build/clang-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$PWD/.build/module-cache"
command="$1"
shift
exec swift "$command" --cache-path .build/cache --scratch-path .build --disable-sandbox "$@"

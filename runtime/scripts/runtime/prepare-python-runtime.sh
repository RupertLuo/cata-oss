#!/bin/sh
set -eu

usage() {
  printf '%s\n' 'usage: prepare-python-runtime.sh --destination <path> --cache-dir <path> [--platform darwin-arm64|darwin-x64] [--lock <path>] [--requirements <path>] [--dry-run|--verify-only]' >&2
  exit 2
}

destination=''
cache_dir=''
platform=''
lock=''
requirements=''
mode=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --destination) destination=$2; shift 2 ;;
    --cache-dir) cache_dir=$2; shift 2 ;;
    --platform) platform=$2; shift 2 ;;
    --lock) lock=$2; shift 2 ;;
    --requirements) requirements=$2; shift 2 ;;
    --dry-run|--verify-only) [ -z "$mode" ] || usage; mode=$1; shift ;;
    *) usage ;;
  esac
done
[ -n "$destination" ] || usage
if [ -z "$cache_dir" ] && [ "$mode" != '--dry-run' ] && [ "$mode" != '--verify-only' ]; then
  usage
fi
if [ -z "$platform" ]; then
  case "$(uname -m)" in
    arm64|aarch64) platform=darwin-arm64 ;;
    x86_64|amd64) platform=darwin-x64 ;;
    *) printf 'unsupported macOS architecture: %s\n' "$(uname -m)" >&2; exit 1 ;;
  esac
fi
case "$platform" in darwin-arm64|darwin-x64) ;; *) usage ;; esac

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
set -- "$script_dir/prepare-python-runtime.mjs" \
  --platform "$platform" \
  --destination "$destination"
[ -z "$cache_dir" ] || set -- "$@" --cache-dir "$cache_dir"
[ -z "$lock" ] || set -- "$@" --lock "$lock"
[ -z "$requirements" ] || set -- "$@" --requirements "$requirements"
[ -z "$mode" ] || set -- "$@" "$mode"
exec node "$@"

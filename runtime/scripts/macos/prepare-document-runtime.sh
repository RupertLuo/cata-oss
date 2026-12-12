#!/bin/sh
set -eu

usage() {
  printf '%s\n' 'usage: prepare-document-runtime.sh --destination <path> [--arch arm64|x64] [--component node|pandoc] [--cache-dir <path>]' >&2
  exit 2
}

destination=''
requested_arch=''
component='all'
cache_dir=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --destination)
      [ "$#" -ge 2 ] || usage
      destination=$2
      shift 2
      ;;
    --arch)
      [ "$#" -ge 2 ] || usage
      requested_arch=$2
      shift 2
      ;;
    --component)
      [ "$#" -ge 2 ] || usage
      component=$2
      shift 2
      ;;
    --cache-dir)
      [ "$#" -ge 2 ] || usage
      cache_dir=$2
      shift 2
      ;;
    *) usage ;;
  esac
done

[ -n "$destination" ] || usage
case "$component" in
  all|node|pandoc) ;;
  *) usage ;;
esac

selected() {
  [ "$component" = all ] || [ "$component" = "$1" ]
}

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd)
lock_path="$repo_root/packaging/macos/document-runtime.lock.json"
[ -f "$lock_path" ] || { printf '%s\n' 'document runtime lock is missing' >&2; exit 1; }

machine_arch=${requested_arch:-$(uname -m)}
case "$machine_arch" in
  arm64|aarch64) arch=arm64 ;;
  x64|x86_64|amd64) arch=x64 ;;
  *) printf 'unsupported macOS architecture: %s\n' "$machine_arch" >&2; exit 1 ;;
esac

lock_value() {
  /usr/bin/plutil -extract "$1" raw -o - "$lock_path"
}

node_version=$(lock_value node.version)
node_url=$(lock_value "node.$arch.url")
node_sha=$(lock_value "node.$arch.sha256")
node_archive_root=$(lock_value "node.$arch.archive_root")
pandoc_version=$(lock_value pandoc.version)
pandoc_url=$(lock_value "pandoc.$arch.url")
pandoc_sha=$(lock_value "pandoc.$arch.sha256")
pandoc_archive_root=$(lock_value "pandoc.$arch.archive_root")
pandoc_license_url=$(lock_value pandoc.license_url)
pandoc_license_sha=$(lock_value pandoc.license_sha256)
pandoc_copyright_url=$(lock_value pandoc.copyright_url)
pandoc_copyright_sha=$(lock_value pandoc.copyright_sha256)

temp_root=$(mktemp -d "${TMPDIR:-/tmp}/catalyst-document-runtime.XXXXXX")
cleanup() { rm -rf -- "$temp_root"; }
trap cleanup EXIT HUP INT TERM

if [ -z "$cache_dir" ]; then
  cache_dir="$temp_root/cache"
fi
if [ -L "$cache_dir" ]; then
  printf 'cache directory must not be a symbolic link: %s\n' "$cache_dir" >&2
  exit 1
fi
mkdir -p "$cache_dir"

verify_sha256() {
  actual=$(shasum -a 256 "$2" | awk '{print $1}')
  [ "$actual" = "$1" ]
}

download_verified() {
  url=$1
  expected_sha=$2
  target=$3
  if [ -L "$target" ]; then
    printf 'cached artifact must not be a symbolic link: %s\n' "$target" >&2
    exit 1
  fi
  if [ -f "$target" ] && verify_sha256 "$expected_sha" "$target"; then
    return
  fi
  rm -f -- "$target"
  incoming="$target.incoming.$$"
  rm -f -- "$incoming"
  if ! curl \
    --fail \
    --location \
    --silent \
    --show-error \
    --connect-timeout 30 \
    --retry 5 \
    --retry-delay 2 \
    --retry-all-errors \
    "$url" \
    --output "$incoming"; then
    rm -f -- "$incoming"
    exit 1
  fi
  if ! verify_sha256 "$expected_sha" "$incoming"; then
    printf 'SHA-256 mismatch for %s\n' "$incoming" >&2
    rm -f -- "$incoming"
    exit 1
  fi
  mv "$incoming" "$target"
}

node_archive="$cache_dir/node-$node_version-$arch.tar.gz"
pandoc_archive="$cache_dir/pandoc-$pandoc_version-$arch.zip"
pandoc_license="$cache_dir/pandoc-$pandoc_version-COPYING.md"
pandoc_copyright="$cache_dir/pandoc-$pandoc_version-COPYRIGHT"

if selected node; then
  download_verified "$node_url" "$node_sha" "$node_archive"
fi
if selected pandoc; then
  download_verified "$pandoc_url" "$pandoc_sha" "$pandoc_archive"
  download_verified "$pandoc_license_url" "$pandoc_license_sha" "$pandoc_license"
  download_verified "$pandoc_copyright_url" "$pandoc_copyright_sha" "$pandoc_copyright"
fi
extract_root="$temp_root/extracted"
stage_root="$temp_root/runtime"
mkdir -p "$extract_root" "$stage_root"

if selected node; then
  mkdir -p "$stage_root/node"
  tar -xzf "$node_archive" -C "$extract_root"
  [ -d "$extract_root/$node_archive_root" ] || {
    printf '%s\n' 'Node archive root is invalid' >&2
    exit 1
  }
  cp -R "$extract_root/$node_archive_root/." "$stage_root/node/"
  node "$script_dir/../runtime/materialize-runtime-symlinks.mjs" "$stage_root/node"
  actual_node=$($stage_root/node/bin/node --version)
  [ "$actual_node" = "v$node_version" ] || {
    printf 'unexpected Node.js version: %s\n' "$actual_node" >&2
    exit 1
  }
fi

if selected pandoc; then
  mkdir -p "$stage_root/pandoc"
  unzip -q "$pandoc_archive" -d "$extract_root"
  [ -f "$extract_root/$pandoc_archive_root/bin/pandoc" ] || {
    printf '%s\n' 'Pandoc archive root is invalid' >&2
    exit 1
  }
  cp "$extract_root/$pandoc_archive_root/bin/pandoc" "$stage_root/pandoc/pandoc"
  cp "$pandoc_license" "$stage_root/pandoc/COPYING.md"
  cp "$pandoc_copyright" "$stage_root/pandoc/COPYRIGHT"
  chmod 0755 "$stage_root/pandoc/pandoc"
  actual_pandoc=$($stage_root/pandoc/pandoc --version | sed -n '1p')
  [ "$actual_pandoc" = "pandoc $pandoc_version" ] || {
    printf 'unexpected Pandoc version: %s\n' "$actual_pandoc" >&2
    exit 1
  }
fi

if [ "$component" = all ]; then
  cat > "$stage_root/runtime-manifest.json" <<EOF
{
  "schema_version": 1,
  "platform": "darwin-$arch",
  "node": {
    "version": "$node_version",
    "entrypoint": "node/bin/node",
    "sha256": "$(shasum -a 256 "$stage_root/node/bin/node" | awk '{print $1}')"
  },
  "pandoc": {
    "version": "$pandoc_version",
    "entrypoint": "pandoc/pandoc",
    "sha256": "$(shasum -a 256 "$stage_root/pandoc/pandoc" | awk '{print $1}')"
  }
}
EOF
fi

destination_parent=$(dirname -- "$destination")
mkdir -p "$destination_parent"
incoming="$destination.incoming.$$"
previous="$destination.previous.$$"
rm -rf -- "$incoming" "$previous"
mv "$stage_root" "$incoming"
if [ -e "$destination" ]; then
  [ ! -L "$destination" ] || { printf 'destination must not be a symbolic link: %s\n' "$destination" >&2; exit 1; }
  mv "$destination" "$previous"
fi
if ! mv "$incoming" "$destination"; then
  [ ! -e "$previous" ] || mv "$previous" "$destination"
  exit 1
fi
rm -rf -- "$previous"
printf 'Document runtime component %s staged at %s\n' "$component" "$destination"

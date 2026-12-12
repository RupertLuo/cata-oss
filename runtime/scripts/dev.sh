#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_VERSION="$(tr -d '[:space:]' < "$ROOT_DIR/.node-version")"
NODE_BIN="$HOME/.nvm/versions/node/v$NODE_VERSION/bin"

if [[ -d "$NODE_BIN" ]]; then
    export PATH="$NODE_BIN:$PATH"
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
    printf '%s\n' 'scripts/dev.sh is intended for macOS development.' >&2
    exit 1
fi

if [[ "$(uname -m)" != "arm64" && "$(uname -m)" != "x86_64" ]]; then
    printf 'Unsupported macOS architecture: %s\n' "$(uname -m)" >&2
    exit 1
fi

for tool in cargo rustc node pnpm; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'Missing required tool: %s\n' "$tool" >&2
        exit 1
    fi
done

if [[ "$(rustc --version)" != rustc\ 1.95.0\ * ]]; then
    printf 'This repository requires Rust 1.95.0; found: %s\n' "$(rustc --version)" >&2
    exit 1
fi

if [[ "$(node --version)" != "v$NODE_VERSION" ]]; then
    printf 'This repository requires Node %s; found: %s\n' "$NODE_VERSION" "$(node --version)" >&2
    exit 1
fi

if [[ "$(pnpm --version)" != "11.7.0" ]]; then
    printf 'This repository requires pnpm 11.7.0; found: %s\n' "$(pnpm --version)" >&2
    exit 1
fi

if [[ ! -d "$ROOT_DIR/../codex" ]]; then
    printf 'Missing sibling Codex checkout: %s\n' "$ROOT_DIR/../codex" >&2
    exit 1
fi

# Cargo incremental artifacts are local to this checkout. sccache and Cargo incremental compilation
# are mutually exclusive, so prefer the reusable compiler cache when it is installed.
if command -v sccache >/dev/null 2>&1; then
    export RUSTC_WRAPPER="${RUSTC_WRAPPER:-sccache}"
    export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
else
    export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
fi

export CODEX_HOME="${CODEX_HOME:-$ROOT_DIR/target/dev-user-data/codex-home}"
export CATALYST_PROVIDER_CATALOG_FILE="${CATALYST_PROVIDER_CATALOG_FILE:-$ROOT_DIR/example.toml}"
mkdir -p "$CODEX_HOME"

cd "$ROOT_DIR"
cargo metadata --locked --no-deps --format-version 1 >/dev/null

mode="${1:-app-server}"
if [[ $# -gt 0 ]]; then
    shift
fi

case "$mode" in
    app-server)
        # Prewarm is mtime-aware and avoids blocking a host's startup handshake.
        cargo run --locked -p catalyst-app-server -- --prewarm-source-cache "$ROOT_DIR/skills"
        exec cargo run --locked -p catalyst-app-server -- \
            --private-skills-source "$ROOT_DIR/skills" "$@"
        ;;
    tui)
        exec cargo run --locked -p catalyst-codex -- "$@"
        ;;
    check)
        cargo check --locked -p catalyst-app-server -p catalyst-codex
        ;;
    *)
        printf 'Usage: %s [app-server|tui|check] [arguments...]\n' "${BASH_SOURCE[0]}" >&2
        exit 2
        ;;
esac

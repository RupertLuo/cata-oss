#!/usr/bin/env bash
set -Eeuo pipefail
readonly SHARE_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SHARE_REPO_ROOT"
# Reuse the standard toolchain selection; all Runtime preparation and process
# ownership stay with the source launcher. No released/installed data is used.
source "$SHARE_REPO_ROOT/scripts/macos-dev.sh"
select_locked_node
verify_host_and_tools
export CATALYST_DEV_SHARE_EXTENSION=1
export CATALYST_DEV_RUNTIME_ISOLATION=1
export CATALYST_CODEX_CARGO_TARGET_DIR="$SHARE_REPO_ROOT/target/source-runtime"
node "$SHARE_REPO_ROOT/apps/desktop/node_modules/electron/install.js"
node "$SHARE_REPO_ROOT/scripts/development/prepare-share-extension.mjs"
exec "$SHARE_REPO_ROOT/scripts/macos-dev.sh" --source

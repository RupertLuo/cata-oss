#!/usr/bin/env bash

set -Eeuo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly DESKTOP_ROOT="${REPO_ROOT}/apps/desktop"
readonly EXPECTED_NODE="$(tr -d '[:space:]' < "${REPO_ROOT}/.node-version")"
readonly EXPECTED_PNPM="$(jq -r '.packageManager | split("@")[1]' "${REPO_ROOT}/package.json")"
readonly EXPECTED_RUST="$(sed -n 's/^channel = "\([^"]*\)"/\1/p' "${REPO_ROOT}/rust-toolchain.toml")"
readonly MINIMUM_MACOS="13.5"

usage() {
  cat <<'EOF'
Usage: ./scripts/macos-dev.sh [--check | --source]

  --check   Verify the local toolchain, installed dependencies, and release locks.
            Does not download assets or start Electron.
  --source  Build Agent Runtime and Local Backend from local source checkouts
            (catalyst-codex-private + codex) and launch with source Skills.
            Does not require CATALYST_RELEASE_TOKEN or pre-built vendor binaries.
EOF
}

fail() {
  printf 'macOS development check failed: %s\n' "$1" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

version_at_least() {
  local actual_major="" actual_minor="" actual_patch="" actual_extra=""
  local required_major="" required_minor="" required_patch="" required_extra=""
  IFS=. read -r actual_major actual_minor actual_patch actual_extra <<< "$1"
  IFS=. read -r required_major required_minor required_patch required_extra <<< "$2"
  actual_minor="${actual_minor:-0}"
  actual_patch="${actual_patch:-0}"
  required_minor="${required_minor:-0}"
  required_patch="${required_patch:-0}"
  [[ -z "${actual_extra}" && -z "${required_extra}" ]] || return 1
  [[ "${actual_major}" =~ ^[0-9]+$ && "${actual_minor}" =~ ^[0-9]+$ \
    && "${actual_patch}" =~ ^[0-9]+$ && "${required_major}" =~ ^[0-9]+$ \
    && "${required_minor}" =~ ^[0-9]+$ && "${required_patch}" =~ ^[0-9]+$ ]] || return 1
  (( actual_major > required_major )) && return 0
  (( actual_major < required_major )) && return 1
  (( actual_minor > required_minor )) && return 0
  (( actual_minor < required_minor )) && return 1
  (( actual_patch >= required_patch ))
}

select_locked_node() {
  local current=""
  if command -v node >/dev/null 2>&1; then
    current="$(node -p 'process.versions.node')"
  fi
  if [[ "${current}" == "${EXPECTED_NODE}" ]]; then
    return
  fi

  local nvm_root="${NVM_DIR:-${HOME}/.nvm}"
  local locked_bin="${nvm_root}/versions/node/v${EXPECTED_NODE}/bin"
  if [[ -x "${locked_bin}/node" ]]; then
    export PATH="${locked_bin}:${PATH}"
  fi
}

verify_host_and_tools() {
  [[ "$(uname -s)" == "Darwin" ]] || fail "this launcher only supports macOS"
  [[ "$(uname -m)" == "arm64" ]] || fail "this launcher requires Apple Silicon (arm64)"
  local macos_version
  macos_version="$(sw_vers -productVersion)"
  version_at_least "${macos_version}" "${MINIMUM_MACOS}" \
    || fail "macOS ${MINIMUM_MACOS} or newer is required (found ${macos_version})"

  require_command jq
  require_command git
  require_command node
  require_command pnpm
  require_command cargo
  require_command rustc
  require_command xcode-select

  [[ "$(node -p 'process.versions.node')" == "${EXPECTED_NODE}" ]] \
    || fail "Node ${EXPECTED_NODE} is required (see .node-version)"
  [[ "$(pnpm --version)" == "${EXPECTED_PNPM}" ]] \
    || fail "pnpm ${EXPECTED_PNPM} is required (see packageManager in package.json)"
  [[ "$(rustc --version | awk '{print $2}')" == "${EXPECTED_RUST}" ]] \
    || fail "Rust ${EXPECTED_RUST} is required (see rust-toolchain.toml)"
  xcode-select -p >/dev/null 2>&1 \
    || fail "Xcode Command Line Tools are not configured; run xcode-select --install"
}

verify_installed_dependencies() {
  [[ -d "${REPO_ROOT}/node_modules" ]] \
    || fail "Node dependencies are missing; run pnpm install --frozen-lockfile"
  [[ -x "${DESKTOP_ROOT}/node_modules/.bin/vite" ]] \
    || fail "Vite is missing; run pnpm install --frozen-lockfile"
  [[ -x "${DESKTOP_ROOT}/node_modules/.bin/electron" ]] \
    || fail "Electron is missing; run pnpm install --frozen-lockfile"
  node "${REPO_ROOT}/scripts/development/verify-dependencies.mjs" "$@"
  pnpm --dir "${REPO_ROOT}" check:development-locks
}

main() {
  local mode="${1:-}"
  case "${mode}" in
    ""|--check|--source) ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac

  cd "${REPO_ROOT}"
  select_locked_node
  verify_host_and_tools

  if [[ "${mode}" == "--check" ]]; then
    verify_installed_dependencies
    printf 'macOS development environment is ready (Node %s, pnpm %s, Rust %s).\n' \
      "${EXPECTED_NODE}" "${EXPECTED_PNPM}" "${EXPECTED_RUST}"
    exit 0
  fi

  if [[ "${mode}" == "--source" ]]; then
    pnpm install --frozen-lockfile --prefer-offline
    verify_installed_dependencies --source-runtime
    printf 'Starting Catalyst development app (source build mode).\n'
    printf '  Renderer: http://127.0.0.1:1420\n'
    printf 'Press Ctrl-C once to stop.\n'
    exec pnpm --dir apps/desktop electron:skills
  fi

  # Reconcile the workspace against the committed lockfile. prefer-offline reuses pnpm's local
  # content-addressed store and reaches the network only for packages that are not cached yet.
  pnpm install --frozen-lockfile --prefer-offline
  verify_installed_dependencies

  # This prepares (or verifies and reuses) the full schema-2 development vendor. The preparer only
  # needs private Release credentials when the verified cache is missing or stale. It accepts
  # CATALYST_RELEASE_TOKEN from the caller and never receives a token as a command-line argument.
  if [[ -n "${CATALYST_RELEASE_TOKEN:-}" ]]; then
    node "${REPO_ROOT}/scripts/prepare-electron-vendor.mjs" \
      --run-profile development --platform darwin-arm64
  else
    env -u GH_TOKEN -u GITHUB_TOKEN \
      node "${REPO_ROOT}/scripts/prepare-electron-vendor.mjs" \
        --run-profile development --platform darwin-arm64
  fi

  # Release credentials end at preparation and are never inherited by Electron or its children.
  unset CATALYST_RELEASE_TOKEN GH_TOKEN GITHUB_TOKEN
  # Product Account test credentials and explicit session paths belong to an outer test driver.
  # Standard development never passes them into Electron, Local Backend, or Agent Runtime.
  unset CATALYST_TEST_ACCOUNT_EMAIL CATALYST_TEST_ACCOUNT_PASSWORD
  unset CATALYST_E2E_ACCOUNT_EMAIL CATALYST_E2E_ACCOUNT_PASSWORD CATALYST_PRODUCT_SESSION_FILE
  [[ "${CATALYST_DEV_USE_PRODUCTION_HOME:-}" != "1" ]] \
    || fail "CATALYST_DEV_USE_PRODUCTION_HOME is forbidden; development data must stay isolated"
  unset CATALYST_DEV_USE_PRODUCTION_HOME

  readonly ACTIVE_VENDOR="${DESKTOP_ROOT}/vendor/catalyst/development/darwin-arm64/active.json"
  [[ "$(jq -r '.schemaVersion // empty' "${ACTIVE_VENDOR}")" == "2" ]] \
    || fail "development vendor is not the required full schema-2 layout"

  local data_root
  local -a data_root_args=(
    --default-base "${REPO_ROOT}/target/dev-user-data"
    --worktree-root "${REPO_ROOT}"
  )
  if [[ "${CATALYST_PRODUCT_ACCOUNT_AUTHORITY:-live}" == "mock" ]]; then
    data_root_args+=(--mock)
  fi
  if ! data_root="$(
    node "${REPO_ROOT}/scripts/development/launch/development-data-root.mjs" \
      "${data_root_args[@]}" 2>&1
  )"; then
    fail "${data_root}"
  fi
  mkdir -p "${data_root}"
  export CATALYST_DATA_ROOT="${data_root}"
  unset CATALYST_DEV_DATA_ROOT

  printf 'Starting Catalyst development app.\n'
  printf '  Renderer: http://127.0.0.1:1420\n'
  printf '  Isolated data: %s\n' "${CATALYST_DATA_ROOT}"
  printf 'Press Ctrl-C once to stop Vite, Electron, and their child processes.\n'

  cd "${DESKTOP_ROOT}"
  exec pnpm exec concurrently -k --names vite,electron \
    "vite --host 127.0.0.1 --port 1420 --strictPort" \
    "wait-on tcp:127.0.0.1:1420 && electron ."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi

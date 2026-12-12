#!/bin/bash
set -euo pipefail

if [[ -n "${CATALYST_ORIGINAL_KEYCHAINS:-}" && -f "$CATALYST_ORIGINAL_KEYCHAINS" ]]; then
  original=()
  while IFS= read -r keychain; do
    keychain="${keychain#"${keychain%%[![:space:]]*}"}"
    keychain="${keychain%"${keychain##*[![:space:]]}"}"
    original+=("${keychain//\"/}")
  done < "$CATALYST_ORIGINAL_KEYCHAINS"
  if (( ${#original[@]} > 0 )); then security list-keychains -d user -s "${original[@]}"; fi
fi
if [[ -n "${CATALYST_SIGNING_KEYCHAIN:-}" && -f "$CATALYST_SIGNING_KEYCHAIN" ]]; then
  security delete-keychain "$CATALYST_SIGNING_KEYCHAIN" || true
fi
rm -f "${APPLE_API_KEY:-}" "${CATALYST_ORIGINAL_KEYCHAINS:-}"

#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGED="$ROOT/.deps/webrtc-audio-processing"

test -f "$STAGED/lib/libcatalyst_webrtc_aec.a"
test -f "$STAGED/include/catalyst_webrtc_aec.h"
cmake -DREPO_ROOT="$ROOT" -P "$ROOT/cmake/VerifyWebRtcApm.cmake"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -R "$STAGED" "$TMP/webrtc-audio-processing"
printf x >> "$TMP/webrtc-audio-processing/lib/libcatalyst_webrtc_aec.a"

if cmake -DREPO_ROOT="$ROOT" \
    -DWEBRTC_APM_ROOT="$TMP/webrtc-audio-processing" \
    -P "$ROOT/cmake/VerifyWebRtcApm.cmake" >"$TMP/output" 2>&1; then
    echo "tampered WebRTC APM archive was accepted" >&2
    exit 1
fi

grep -q "WebRTC APM library SHA-256 mismatch" "$TMP/output"

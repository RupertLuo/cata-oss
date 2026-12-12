#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPS="$REPO_ROOT/.deps/sherpa-nano"
DOWNLOADS="$DEPS/downloads"
SDK="$DEPS/sdk"
MODELS="$DEPS/models"
SOURCE="$DEPS/source"
LOCK="$REPO_ROOT/deps/sherpa-nano.lock.json"

mkdir -p "$DOWNLOADS" "$MODELS"

read_lock() {
    python3 - "$LOCK" "$1" <<'PY'
import json
import sys
value = json.load(open(sys.argv[1], encoding="utf-8"))
for part in sys.argv[2].split("."):
    value = value[int(part)] if isinstance(value, list) else value[part]
print(value)
PY
}

verify_sha256() {
    local file="$1"
    local expected="$2"
    printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c - >/dev/null
}

download_verified() {
    local destination="$1"
    local url="$2"
    local sha256="$3"
    local reusable="${4:-}"

    if [[ -f "$destination" ]] && verify_sha256 "$destination" "$sha256"; then
        return
    fi
    rm -f "$destination"
    if [[ -n "$reusable" && -f "$reusable" ]] && verify_sha256 "$reusable" "$sha256"; then
        cp "$reusable" "$destination.tmp"
    else
        curl -fL --retry 3 --retry-delay 2 "$url" -o "$destination.tmp"
    fi
    verify_sha256 "$destination.tmp" "$sha256"
    mv "$destination.tmp" "$destination"
}

SHERPA_REVISION="$(read_lock sherpaOnnx.revision)"
SHERPA_REPOSITORY="$(read_lock sherpaOnnx.repository)"
WHEEL_NAME="$(read_lock sherpaOnnx.macosArm64CoreWheel.fileName)"
WHEEL_URL="$(read_lock sherpaOnnx.macosArm64CoreWheel.url)"
WHEEL_SHA="$(read_lock sherpaOnnx.macosArm64CoreWheel.sha256)"
MODEL_NAME="$(read_lock assets.0.fileName)"
MODEL_URL="$(read_lock assets.0.url)"
MODEL_SHA="$(read_lock assets.0.sha256)"
VAD_NAME="$(read_lock assets.1.fileName)"
VAD_URL="$(read_lock assets.1.url)"
VAD_SHA="$(read_lock assets.1.sha256)"

download_verified "$DOWNLOADS/$WHEEL_NAME" "$WHEEL_URL" "$WHEEL_SHA" "/tmp/sherpa-wheel/$WHEEL_NAME"
download_verified "$DOWNLOADS/$MODEL_NAME" "$MODEL_URL" "$MODEL_SHA" \
    "$REPO_ROOT/.deps/funasr-nano-mvp/downloads/$MODEL_NAME"
download_verified "$DOWNLOADS/$VAD_NAME" "$VAD_URL" "$VAD_SHA" \
    "$REPO_ROOT/.deps/funasr-nano-mvp/downloads/$VAD_NAME"

if [[ ! -d "$SDK/sherpa_onnx" ]]; then
    rm -rf "$SDK.tmp"
    mkdir -p "$SDK.tmp"
    ditto -x -k "$DOWNLOADS/$WHEEL_NAME" "$SDK.tmp"
    test -f "$SDK.tmp/sherpa_onnx/include/sherpa-onnx/c-api/c-api.h"
    test -f "$SDK.tmp/sherpa_onnx/lib/libsherpa-onnx-c-api.dylib"
    test -f "$SDK.tmp/sherpa_onnx/lib/libonnxruntime.1.27.0.dylib"
    mv "$SDK.tmp" "$SDK"
fi

MODEL_DIR_NAME="${MODEL_NAME%.tar.bz2}"
if [[ ! -d "$MODELS/$MODEL_DIR_NAME" ]]; then
    rm -rf "$MODELS/$MODEL_DIR_NAME.tmp"
    mkdir -p "$MODELS/$MODEL_DIR_NAME.tmp"
    tar -xjf "$DOWNLOADS/$MODEL_NAME" -C "$MODELS/$MODEL_DIR_NAME.tmp" --strip-components=1
    test -f "$MODELS/$MODEL_DIR_NAME.tmp/encoder_adaptor.int8.onnx"
    test -f "$MODELS/$MODEL_DIR_NAME.tmp/embedding.int8.onnx"
    test -f "$MODELS/$MODEL_DIR_NAME.tmp/llm.int8.onnx"
    test -d "$MODELS/$MODEL_DIR_NAME.tmp/Qwen3-0.6B"
    mv "$MODELS/$MODEL_DIR_NAME.tmp" "$MODELS/$MODEL_DIR_NAME"
fi
if [[ ! -f "$MODELS/$VAD_NAME" ]] || ! verify_sha256 "$MODELS/$VAD_NAME" "$VAD_SHA"; then
    cp "$DOWNLOADS/$VAD_NAME" "$MODELS/$VAD_NAME.tmp"
    verify_sha256 "$MODELS/$VAD_NAME.tmp" "$VAD_SHA"
    mv "$MODELS/$VAD_NAME.tmp" "$MODELS/$VAD_NAME"
fi

if [[ ! -d "$SOURCE/.git" ]]; then
    rm -rf "$SOURCE.tmp"
    git clone --filter=blob:none --no-checkout "$SHERPA_REPOSITORY" "$SOURCE.tmp"
    git -C "$SOURCE.tmp" checkout --detach "$SHERPA_REVISION"
    mv "$SOURCE.tmp" "$SOURCE"
fi
ACTUAL_REVISION="$(git -C "$SOURCE" rev-parse HEAD)"
if [[ "$ACTUAL_REVISION" != "$SHERPA_REVISION" ]]; then
    echo "sherpa-onnx revision mismatch: expected $SHERPA_REVISION, got $ACTUAL_REVISION" >&2
    exit 1
fi

echo "sherpa-onnx Nano SDK and models are ready at $DEPS"

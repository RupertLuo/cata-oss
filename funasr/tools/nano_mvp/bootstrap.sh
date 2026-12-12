#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
DEPS="$ROOT/.deps/funasr-nano-mvp"
DOWNLOADS="$DEPS/downloads"
MODELS="$DEPS/models"
VENV="$DEPS/venv"
MODEL_ARCHIVE="sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2"
MODEL_DIR="sherpa-onnx-funasr-nano-int8-2025-12-30"

mkdir -p "$DOWNLOADS" "$MODELS"

download() {
    local name="$1"
    local url="$2"
    if [[ ! -f "$DOWNLOADS/$name" ]]; then
        curl -fL --retry 3 -o "$DOWNLOADS/$name.part" "$url"
        mv "$DOWNLOADS/$name.part" "$DOWNLOADS/$name"
    fi
}

download \
    "$MODEL_ARCHIVE" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$MODEL_ARCHIVE"
download \
    "silero_vad.onnx" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx"

(cd "$DOWNLOADS" && shasum -a 256 -c "$SCRIPT_DIR/assets.sha256")

if [[ ! -f "$MODELS/$MODEL_DIR/embedding.int8.onnx" ]]; then
    temporary="$MODELS/.extract-$$"
    rm -rf "$temporary"
    mkdir -p "$temporary"
    tar -xjf "$DOWNLOADS/$MODEL_ARCHIVE" -C "$temporary"
    rm -rf "$MODELS/$MODEL_DIR"
    mv "$temporary/$MODEL_DIR" "$MODELS/$MODEL_DIR"
    rmdir "$temporary"
fi

if [[ ! -f "$MODELS/silero_vad.onnx" ]]; then
    cp "$DOWNLOADS/silero_vad.onnx" "$MODELS/silero_vad.onnx.tmp"
    mv "$MODELS/silero_vad.onnx.tmp" "$MODELS/silero_vad.onnx"
fi

if [[ ! -x "$VENV/bin/python" ]]; then
    python3 -m venv "$VENV"
fi
"$VENV/bin/python" -m pip install --disable-pip-version-check -r "$SCRIPT_DIR/requirements.txt"
"$VENV/bin/python" - <<'PY'
import importlib.metadata
import sherpa_onnx

assert importlib.metadata.version("sherpa-onnx") == "1.13.4"
print("sherpa-onnx 1.13.4 ready")
PY

echo "Fun-ASR-Nano MVP dependencies ready in $DEPS"

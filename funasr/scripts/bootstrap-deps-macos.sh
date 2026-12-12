#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPS_DIR="$REPO_ROOT/.deps"

echo "=== Installing Homebrew dependencies ==="
for formula in cmake ninja ffmpeg nlohmann-json cli11 doctest; do
    if ! brew list --versions "$formula" >/dev/null 2>&1; then
        HOMEBREW_NO_AUTO_UPDATE=1 brew install "$formula"
    fi
done

echo "=== Downloading ONNX Runtime macOS arm64 ==="
ONNX_VERSION="1.16.1"
ONNX_URL="https://github.com/microsoft/onnxruntime/releases/download/v${ONNX_VERSION}/onnxruntime-osx-arm64-${ONNX_VERSION}.tgz"
ONNX_DIR="$DEPS_DIR/onnxruntime-osx-arm64-${ONNX_VERSION}"
mkdir -p "$DEPS_DIR"
if [ ! -d "$ONNX_DIR" ]; then
    curl -sL "$ONNX_URL" -o /tmp/onnxruntime.tgz
    mkdir -p "$ONNX_DIR"
    tar -xzf /tmp/onnxruntime.tgz -C "$ONNX_DIR" --strip-components=1
    rm /tmp/onnxruntime.tgz
    echo "ONNX Runtime extracted to $ONNX_DIR"
else
    echo "ONNX Runtime already present at $ONNX_DIR"
fi

echo "=== Cloning FunASR C++ Runtime ==="
FUNASR_COMMIT=$(python3 -c "
import json
with open('$REPO_ROOT/deps.lock.json') as f:
    d = json.load(f)
print(d['funasr']['commit'])
")
FUNASR_DIR="$DEPS_DIR/funasr"
if [ ! -d "$FUNASR_DIR" ]; then
    mkdir -p "$FUNASR_DIR"
    curl -sL "https://github.com/modelscope/FunASR/archive/${FUNASR_COMMIT}.tar.gz" \
        -o /tmp/funasr.tar.gz
    tar -xzf /tmp/funasr.tar.gz -C "$FUNASR_DIR" --strip-components=1
    rm /tmp/funasr.tar.gz
fi

echo "=== Building FunASR C++ Runtime for macOS ==="
FUNASR_RUNTIME_DIR="$FUNASR_DIR/runtime/onnxruntime"
FUNASR_BUILD_DIR="$DEPS_DIR/funasr-build"
FUNASR_INSTALL_DIR="$DEPS_DIR/install"
mkdir -p "$FUNASR_BUILD_DIR"
# Locked upstream OpenFST has a copy-constructor typo rejected by current Clang.
python3 - "$FUNASR_RUNTIME_DIR/third_party/openfst/src/include/fst/bi-table.h" <<'PYFIX'
from pathlib import Path
import sys
path = Path(sys.argv[1])
source = path.read_text()
before, after = "selector_(new S(table.s_))", "selector_(new S(*table.selector_))"
if source.count(before) == 1:
    path.write_text(source.replace(before, after))
elif source.count(after) != 1:
    raise SystemExit("unexpected pinned OpenFST source")
PYFIX
python3 - "$FUNASR_RUNTIME_DIR" <<'PYHEADERS'
from pathlib import Path
import sys
root = Path(sys.argv[1])
p = root / "src/precomp.h"
s = p.read_text().replace('#include <onnxruntime/onnxruntime_cxx_api.h>', '#include "onnxruntime_run_options_config_keys.h"\n#include "onnxruntime_cxx_api.h"')
p.write_text(s)
p = root / "include/offline-stream.h"
s = p.read_text().replace('#include "com-define.h"\n#endif', '#endif\n#include "com-define.h"')
p.write_text(s)
PYHEADERS
cmake -S "$FUNASR_RUNTIME_DIR" -B "$FUNASR_BUILD_DIR" \
    -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_INSTALL_PREFIX="$FUNASR_INSTALL_DIR" \
    -DONNXRUNTIME_DIR="$ONNX_DIR" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_CXX_STANDARD=14 \
    -DBUILD_SHARED_LIBS=ON
cmake --build "$FUNASR_BUILD_DIR" --target funasr -j4
mkdir -p "$FUNASR_INSTALL_DIR/lib" "$FUNASR_INSTALL_DIR/include"
cp "$FUNASR_RUNTIME_DIR/include/funasrruntime.h" "$FUNASR_INSTALL_DIR/include/"
find "$FUNASR_BUILD_DIR" -name '*.dylib' \( -type f -o -type l \) -exec cp -P {} "$FUNASR_INSTALL_DIR/lib/" \;
for library in libfunasr.dylib libyaml-cpp.0.6.dylib libfst.16.dylib libglog.1.dylib; do
    test -f "$FUNASR_INSTALL_DIR/lib/$library"
done


echo "=== Cloning 3D-Speaker for speakerlab runtime ==="
SPEAKER_COMMIT=$(python3 -c "
import json
with open('$REPO_ROOT/deps.lock.json') as f:
    d = json.load(f)
print(d['speakerlab']['commit'])
")
SPEAKER_DIR="$DEPS_DIR/3d-speaker"
if [ ! -d "$SPEAKER_DIR" ]; then
    mkdir -p "$SPEAKER_DIR"
    curl -sL "https://github.com/modelscope/3D-Speaker/archive/${SPEAKER_COMMIT}.tar.gz" \
        -o /tmp/speaker.tar.gz
    tar -xzf /tmp/speaker.tar.gz -C "$SPEAKER_DIR" --strip-components=1
    rm /tmp/speaker.tar.gz
fi

echo ""
echo "=== Bootstrap complete ==="
echo "ONNX Runtime: $ONNX_DIR"
echo "FunASR install: $FUNASR_INSTALL_DIR"
echo "3D-Speaker: $SPEAKER_DIR"
echo ""
echo "Next: run scripts/prepare-models.sh to download models"

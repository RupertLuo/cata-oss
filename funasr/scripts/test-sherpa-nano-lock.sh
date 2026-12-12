#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

python3 - "$REPO_ROOT" <<'PY'
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
lock_path = root / "deps" / "sherpa-nano.lock.json"
lock = json.loads(lock_path.read_text(encoding="utf-8"))

assert lock["schemaVersion"] == 1
assert lock["sherpaOnnx"]["version"] == "1.13.4"
assert lock["sherpaOnnx"]["revision"] == "8e7ca3cdfae616420b951ce063dc53dbcf2cc572"
assert lock["sherpaOnnx"]["onnxRuntimeVersion"] == "1.27.0"
assert len(lock["sherpaOnnx"]["revision"]) == 40
assert lock["sherpaOnnx"]["macosArm64CoreWheel"]["sha256"] == (
    "7820183581b711a68e30281a4fb36c0af8ef5615bfc789234fb259439824a014"
)

assets = {item["fileName"]: item for item in lock["assets"]}
assert assets["sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2"]["sha256"] == (
    "eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b"
)
assert assets["silero_vad.onnx"]["sha256"] == (
    "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"
)
assert lock["sidecar"]["executable"] == "funasr-nano-sidecar"
assert lock["sidecar"]["linkage"] == "separate-process"

bootstrap = (root / "scripts" / "bootstrap-sherpa-nano-macos.sh").read_text(
    encoding="utf-8"
)
assert ".deps/sherpa-nano" in bootstrap
assert "shasum -a 256" in bootstrap
assert "rev-parse HEAD" in bootstrap

root_cmake = (root / "CMakeLists.txt").read_text(encoding="utf-8")
sidecar_cmake = (root / "sidecar" / "nano" / "CMakeLists.txt").read_text(
    encoding="utf-8"
)
assert "FUNASR_BUILD_NANO_SIDECAR" in root_cmake
assert "add_subdirectory(sidecar/nano)" in root_cmake
assert "add_executable(funasr-nano-sidecar" in sidecar_cmake
assert "sherpa-onnx-c-api" in sidecar_cmake
assert "target_link_libraries(funasr_portable_core" not in sidecar_cmake
assert "@loader_path/lib/nano" in sidecar_cmake

package = (root / "scripts" / "build-package-macos.sh").read_text(encoding="utf-8")
assert 'cp "$NANO_SIDECAR" "$STAGE/"' in package
assert 'cp -R "$NANO_MODELS" "$STAGE/models/nano"' in package
assert 'libsherpa-onnx-c-api.dylib" "$STAGE/lib/nano/' in package
assert 'libonnxruntime.1.27.0.dylib" "$STAGE/lib/nano/' in package
PY

echo "sherpa Nano dependency lock is valid"

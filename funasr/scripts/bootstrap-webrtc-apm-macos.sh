#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPS_DIR="$REPO_ROOT/.deps"
DEPOT_DIR="$DEPS_DIR/depot_tools"
CHECKOUT_DIR="$DEPS_DIR/webrtc-checkout"
SOURCE_DIR="$CHECKOUT_DIR/src"
STAGE_DIR="$DEPS_DIR/webrtc-audio-processing"
WEBRTC_COMMIT="81630fe02b592718144646d038237653996c560c"
DEPOT_COMMIT="9073d17d5650ede601bc1f59c822973d2c25b86a"

mkdir -p "$DEPS_DIR"

if [ ! -d "$DEPOT_DIR/.git" ]; then
    git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git "$DEPOT_DIR"
fi
git -C "$DEPOT_DIR" fetch origin "$DEPOT_COMMIT"
git -C "$DEPOT_DIR" checkout --detach "$DEPOT_COMMIT"

export DEPOT_TOOLS_UPDATE=0
export PATH="$DEPOT_DIR:$PATH"

mkdir -p "$CHECKOUT_DIR"
cat > "$CHECKOUT_DIR/.gclient" <<'EOF'
solutions = [
  {
    "name": "src",
    "url": "https://webrtc.googlesource.com/src.git",
    "deps_file": "DEPS",
    "custom_deps": {
      "src/third_party/rust-toolchain": None,
    },
  },
]
target_os = ["mac"]
EOF

if [ "$(git -C "$SOURCE_DIR" rev-parse HEAD 2>/dev/null || true)" != "$WEBRTC_COMMIT" ] || \
   [ ! -d "$SOURCE_DIR/modules/audio_processing" ] || \
   [ ! -d "$SOURCE_DIR/third_party/abseil-cpp/absl" ]; then
    (
        cd "$CHECKOUT_DIR"
        gclient sync --no-history --nohooks --revision "src@$WEBRTC_COMMIT"
    )
else
    echo "Reusing locked WebRTC checkout at $WEBRTC_COMMIT"
fi

if [ ! -x "$SOURCE_DIR/buildtools/mac/gn" ]; then
    printf '%s\n' \
        'gn/gn/mac-arm64 git_revision:8d35b83847d1bf61bad0b8176a8aab6afc052ae1' |
        "$DEPOT_DIR/cipd" ensure -root "$SOURCE_DIR/buildtools/mac" -ensure-file -
fi

if [ ! -f "$SOURCE_DIR/build/config/gclient_args.gni" ]; then
    cat > "$SOURCE_DIR/build/config/gclient_args.gni" <<'EOF'
# Generated from the locked WebRTC DEPS values for this standalone build.
declare_args() {
  android_ndk_version = "2@30.0.14608247"
  generate_location_tags = true
}
EOF
fi

BUILD_PATH="$PATH"
if ! xcodebuild -version >/dev/null 2>&1; then
    TOOL_SHIM_DIR="$CHECKOUT_DIR/tool-shims"
    COMMAND_LINE_XCODE="$CHECKOUT_DIR/command-line-xcode"
    mkdir -p "$TOOL_SHIM_DIR"
    mkdir -p "$COMMAND_LINE_XCODE/Platforms/MacOSX.platform/Developer/SDKs"
    mkdir -p "$COMMAND_LINE_XCODE/Toolchains/XcodeDefault.xctoolchain/usr"
    ln -sfn /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk \
        "$COMMAND_LINE_XCODE/Platforms/MacOSX.platform/Developer/SDKs/MacOSX26.1.sdk"
    ln -sfn /Library/Developer/CommandLineTools/usr/bin \
        "$COMMAND_LINE_XCODE/Toolchains/XcodeDefault.xctoolchain/usr/bin"
    cat > "$TOOL_SHIM_DIR/xcodebuild" <<'EOF'
#!/usr/bin/env bash
printf 'Xcode 26.1\nBuild version 17B55\n'
EOF
    cat > "$TOOL_SHIM_DIR/xcrun" <<'EOF'
#!/usr/bin/env bash
if [ "${*: -1}" = "--show-sdk-platform-path" ]; then
    printf '/Library/Developer/CommandLineTools\n'
else
    exec /usr/bin/xcrun "$@"
fi
EOF
    cat > "$TOOL_SHIM_DIR/xcode-select" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "-print-path" ] || [ "\${1:-}" = "-p" ]; then
    printf '%s\\n' '$COMMAND_LINE_XCODE'
else
    exec /usr/bin/xcode-select "\$@"
fi
EOF
    chmod +x "$TOOL_SHIM_DIR/xcodebuild" "$TOOL_SHIM_DIR/xcrun" \
        "$TOOL_SHIM_DIR/xcode-select"
    BUILD_PATH="$TOOL_SHIM_DIR:$BUILD_PATH"
fi
if [ "$(git -C "$SOURCE_DIR" rev-parse HEAD)" != "$WEBRTC_COMMIT" ]; then
    echo "WebRTC checkout is not at the locked commit" >&2
    exit 1
fi

rm -rf "$SOURCE_DIR/catalyst_webrtc_aec"
cp -R "$REPO_ROOT/third_party/webrtc_apm_shim" \
    "$SOURCE_DIR/catalyst_webrtc_aec"
if ! grep -q 'catalyst_webrtc_aec_build' "$SOURCE_DIR/BUILD.gn"; then
    cat >> "$SOURCE_DIR/BUILD.gn" <<'EOF'

# Standalone Catalyst AEC3 archive entry point.
group("catalyst_webrtc_aec_build") {
  deps = [ "//catalyst_webrtc_aec:catalyst_webrtc_aec" ]
}
EOF
fi

(
    cd "$SOURCE_DIR"
    export PATH="$BUILD_PATH"
    "$SOURCE_DIR/buildtools/mac/gn" gen out/catalyst-aec --args='target_os="mac" target_cpu="arm64" is_debug=false is_component_build=false treat_warnings_as_errors=false rtc_include_tests=false rtc_build_examples=false rtc_build_tools=false rtc_enable_protobuf=false rtc_rust=false use_custom_libcxx=false enable_rust=false use_lld=false'
    ninja -C out/catalyst-aec catalyst_webrtc_aec_build
)

ARCHIVE="$(find "$SOURCE_DIR/out/catalyst-aec/obj/catalyst_webrtc_aec" \
    -maxdepth 1 -name 'libcatalyst_webrtc_aec.a' -print -quit)"
if [ -z "$ARCHIVE" ]; then
    echo "WebRTC APM archive was not produced" >&2
    exit 1
fi

rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR/include" "$STAGE_DIR/lib" "$STAGE_DIR/licenses"
cp "$ARCHIVE" "$STAGE_DIR/lib/libcatalyst_webrtc_aec.a"
cp "$REPO_ROOT/third_party/webrtc_apm_shim/catalyst_webrtc_aec.h" \
    "$STAGE_DIR/include/catalyst_webrtc_aec.h"
cp "$SOURCE_DIR/LICENSE" "$STAGE_DIR/licenses/LICENSE"
cp "$SOURCE_DIR/PATENTS" "$STAGE_DIR/licenses/PATENTS"

LIBRARY_SHA="$(shasum -a 256 "$STAGE_DIR/lib/libcatalyst_webrtc_aec.a" | awk '{print $1}')"
HEADER_SHA="$(shasum -a 256 "$STAGE_DIR/include/catalyst_webrtc_aec.h" | awk '{print $1}')"

python3 - "$REPO_ROOT/deps.lock.json" "$LIBRARY_SHA" "$HEADER_SHA" <<'PY'
import json
import os
import sys
import tempfile

path, library_sha, header_sha = sys.argv[1:]
with open(path, encoding="utf-8") as source:
    lock = json.load(source)
lock["webrtc"] = {
    "repo": "https://webrtc.googlesource.com/src",
    "commit": "81630fe02b592718144646d038237653996c560c",
    "depot_tools_repo": "https://chromium.googlesource.com/chromium/tools/depot_tools.git",
    "depot_tools_commit": "9073d17d5650ede601bc1f59c822973d2c25b86a",
    "platform": "darwin-arm64",
    "library_sha256": library_sha,
    "header_sha256": header_sha,
}
directory = os.path.dirname(path)
fd, temporary = tempfile.mkstemp(prefix="deps.lock.", suffix=".json", dir=directory)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(lock, output, ensure_ascii=False, indent=2)
        output.write("\n")
    os.replace(temporary, path)
except BaseException:
    os.unlink(temporary)
    raise
PY

cmake -DREPO_ROOT="$REPO_ROOT" -P "$REPO_ROOT/cmake/VerifyWebRtcApm.cmake"
echo "WebRTC APM staged at $STAGE_DIR"

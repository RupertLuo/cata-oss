#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ARTIFACTS="$REPO_ROOT/artifacts"
STAGE="$ARTIFACTS/funasr-portable-mac-arm64"
ARCH="arm64"

usage() {
    echo "Usage: $0 --version <semver-prerelease> [--allow-unsigned-internal]" >&2
}

VERSION=""
ALLOW_UNSIGNED_INTERNAL=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --version)
            if [ "$#" -lt 2 ]; then
                usage
                exit 2
            fi
            VERSION="$2"
            shift 2
            ;;
        --allow-unsigned-internal)
            ALLOW_UNSIGNED_INTERNAL=1
            shift
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
SIGNING_TEAM_ID="${APPLE_TEAM_ID:-}"
if [ "$ALLOW_UNSIGNED_INTERNAL" -ne 1 ]; then
    if [ -z "$SIGNING_IDENTITY" ]; then
        echo "APPLE_SIGNING_IDENTITY is required for a formal macOS release" >&2
        exit 1
    fi
    if [ -z "$SIGNING_TEAM_ID" ]; then
        echo "APPLE_TEAM_ID is required for a formal macOS release" >&2
        exit 1
    fi
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+$ ]]; then
    echo "--version must be a SemVer prerelease such as 0.1.0-rc.2" >&2
    exit 2
fi

ARCHIVE="$ARTIFACTS/funasr-runtime-darwin-arm64-$VERSION.tar.gz"
MANIFEST="$ARTIFACTS/funasr-release-manifest-darwin-arm64.json"
BREW_PREFIX="${HOMEBREW_PREFIX:-/Users/luoruipu/homebrew}"

cd "$REPO_ROOT"

NANO_ROOT="$REPO_ROOT/.deps/sherpa-nano"
NANO_SIDECAR="$REPO_ROOT/out/build/macos-release/sidecar/nano/funasr-nano-sidecar"

# Only the SDK download stays keyed on absence — it fetches hundreds of megabytes. Compiling never
# is. Both build steps used to be guarded on their own output existing, which reads "an output
# exists" as "the output is current": rc.9's darwin asset carried a funasr compiled eight days
# before the commit the release claimed, missing --session-id and the four *-live subcommands, and
# macOS meeting recording died on launch because Core passes --session-id to every live session.
# The same guard also hid a CMake dependency failure that had broken this build days earlier — with
# the compile skipped, nothing ever ran to report it.
if [ ! -f "$NANO_ROOT/sdk/sherpa_onnx/lib/libsherpa-onnx-c-api.dylib" ]; then
    bash "$REPO_ROOT/scripts/bootstrap-sherpa-nano-macos.sh"
fi

echo "Building release..."
cmake --preset macos-release \
    -DCMAKE_PREFIX_PATH="$BREW_PREFIX" \
    -DFUNASR_BUILD_NANO_SIDECAR=ON
cmake --build --preset macos-release --target funasr-nano-sidecar
cmake --build --preset macos-release
test -x "$NANO_SIDECAR"
test -f "out/build/macos-release/funasr"

WEBRTC_NOTICES="$REPO_ROOT/.deps/webrtc-audio-processing/licenses"
test -f "$WEBRTC_NOTICES/LICENSE"
test -f "$WEBRTC_NOTICES/PATENTS"
if otool -L out/build/macos-release/funasr | grep -qi webrtc; then
    echo "WebRTC APM must be statically linked" >&2
    exit 1
fi

rm -rf "$STAGE"
mkdir -p "$STAGE/lib" "$STAGE/licenses"

echo "=== Copying binary ==="
cp out/build/macos-release/funasr "$STAGE/"
cp "$NANO_SIDECAR" "$STAGE/"
mkdir -p "$STAGE/lib/nano"
cp "$NANO_ROOT/sdk/sherpa_onnx/lib/libsherpa-onnx-c-api.dylib" "$STAGE/lib/nano/"
cp "$NANO_ROOT/sdk/sherpa_onnx/lib/libonnxruntime.1.27.0.dylib" "$STAGE/lib/nano/"
echo "=== Copying dylibs ==="
DEPS_INSTALL="$REPO_ROOT/.deps/install/lib"
ONNX_DIR="$REPO_ROOT/.deps/onnxruntime-osx-arm64-1.16.1/lib"
FFMPEG_DIR="$BREW_PREFIX/opt/ffmpeg/lib"

# Our dylibs
cp "$REPO_ROOT/.deps/install/lib/libfunasr.dylib" "$STAGE/lib/"
cp "$ONNX_DIR/libonnxruntime.1.16.1.dylib" "$STAGE/lib/"
cp "$DEPS_INSTALL/libyaml-cpp.0.6.dylib" "$STAGE/lib/"
cp "$DEPS_INSTALL/libfst.16.dylib" "$STAGE/lib/"
cp "$DEPS_INSTALL/libglog.1.dylib" "$STAGE/lib/"
# Some pinned dependency builds do not link gflags. Copy it only when present;
# never manufacture a dangling package link for an optional library.
if [[ -f "$DEPS_INSTALL/libgflags_nothreads.2.2.dylib" ]]; then
    cp "$DEPS_INSTALL/libgflags_nothreads.2.2.dylib" "$STAGE/lib/"
fi

# Create symlinks for versioned dylibs
cd "$STAGE/lib"
ln -sf libyaml-cpp.0.6.dylib libyaml-cpp.dylib 2>/dev/null || true
ln -sf libfst.16.dylib libfst.dylib 2>/dev/null || true
ln -sf libglog.1.dylib libglog.dylib 2>/dev/null || true
if [[ -f libgflags_nothreads.2.2.dylib ]]; then
    ln -s libgflags_nothreads.2.2.dylib libgflags_nothreads.dylib
fi
cd "$REPO_ROOT"

# FFmpeg dylibs
for lib in libavformat.62.dylib libavcodec.62.dylib libswresample.6.dylib libavutil.60.dylib; do
    cp "$FFMPEG_DIR/$lib" "$STAGE/lib/"
done

echo "=== Collecting transitive native libraries ==="
native_queue=(
    "$STAGE/lib/libavformat.62.dylib"
    "$STAGE/lib/libavcodec.62.dylib"
    "$STAGE/lib/libswresample.6.dylib"
    "$STAGE/lib/libavutil.60.dylib"
)
native_index=0
while [ "$native_index" -lt "${#native_queue[@]}" ]; do
    native_binary="${native_queue[$native_index]}"
    native_index=$((native_index + 1))
    while IFS= read -r dependency; do
        case "$dependency" in
            /System/Library/*|/usr/lib/*|@*)
                continue
                ;;
            /*)
                if [ ! -f "$dependency" ]; then
                    echo "Missing native dependency: $dependency" >&2
                    exit 1
                fi
                dependency_name="$(basename "$dependency")"
                dependency_destination="$STAGE/lib/$dependency_name"
                if [ -e "$dependency_destination" ]; then
                    if ! cmp -s "$dependency" "$dependency_destination"; then
                        echo "Conflicting native dependency basename: $dependency_name" >&2
                        exit 1
                    fi
                    continue
                fi
                cp "$dependency" "$dependency_destination"
                native_queue+=("$dependency_destination")
                ;;
            *)
                echo "Unsupported native dependency path: $dependency" >&2
                exit 1
                ;;
        esac
    done < <(otool -L "$native_binary" | tail -n +2 | awk '{print $1}')
done

echo "=== Fixing dylib paths ==="
cd "$STAGE"

# Fix funasr binary
install_name_tool -change @rpath/libfunasr.dylib @loader_path/lib/libfunasr.dylib funasr
install_name_tool -change @loader_path/libfunasr.dylib @loader_path/lib/libfunasr.dylib funasr
install_name_tool -change @rpath/libonnxruntime.1.16.1.dylib @loader_path/lib/libonnxruntime.1.16.1.dylib funasr
install_name_tool -change "$FFMPEG_DIR/libavformat.62.dylib" @loader_path/lib/libavformat.62.dylib funasr
install_name_tool -change "$FFMPEG_DIR/libavcodec.62.dylib" @loader_path/lib/libavcodec.62.dylib funasr
install_name_tool -change "$FFMPEG_DIR/libswresample.6.dylib" @loader_path/lib/libswresample.6.dylib funasr
install_name_tool -change "$FFMPEG_DIR/libavutil.60.dylib" @loader_path/lib/libavutil.60.dylib funasr

# Fix libfunasr.dylib
install_name_tool -change @rpath/libonnxruntime.1.16.1.dylib @loader_path/libonnxruntime.1.16.1.dylib lib/libfunasr.dylib
install_name_tool -change @rpath/libyaml-cpp.0.6.dylib @loader_path/libyaml-cpp.0.6.dylib lib/libfunasr.dylib
install_name_tool -change @rpath/libfst.16.dylib @loader_path/libfst.16.dylib lib/libfunasr.dylib
install_name_tool -change @rpath/libglog.1.dylib @loader_path/libglog.1.dylib lib/libfunasr.dylib
install_name_tool -id @loader_path/libfunasr.dylib lib/libfunasr.dylib

# Fix libonnxruntime
install_name_tool -id @loader_path/libonnxruntime.1.16.1.dylib lib/libonnxruntime.1.16.1.dylib

# Fix other dylibs
for dylib in libyaml-cpp.0.6.dylib libfst.16.dylib libglog.1.dylib; do
    install_name_tool -id @loader_path/$dylib "lib/$dylib" 2>/dev/null || true
done

# Make every transitive FFmpeg/Homebrew dependency package-local. All of these
# dylibs live in the same directory, so @loader_path resolves without an rpath.
while IFS= read -r dylib; do
    dylib_name="$(basename "$dylib")"
    install_name_tool -id "@loader_path/$dylib_name" "$dylib" 2>/dev/null || true
    while IFS= read -r dependency; do
        case "$dependency" in
            /System/Library/*|/usr/lib/*)
                ;;
            @rpath/*)
                dependency_name="$(basename "$dependency")"
                if [ -f "$STAGE/lib/$dependency_name" ]; then
                    install_name_tool -change "$dependency" \
                        "@loader_path/$dependency_name" "$dylib"
                fi
                ;;
            /*)
                dependency_name="$(basename "$dependency")"
                if [ ! -f "$STAGE/lib/$dependency_name" ]; then
                    echo "Unbundled native dependency: $dependency" >&2
                    exit 1
                fi
                install_name_tool -change "$dependency" \
                    "@loader_path/$dependency_name" "$dylib"
                ;;
        esac
    done < <(otool -L "$dylib" | tail -n +2 | awk '{print $1}')
done < <(find "$STAGE/lib" -maxdepth 1 -type f -name '*.dylib' | sort)

# The Nano sidecar and its libraries use their own package-local directory.
install_name_tool -change @rpath/libsherpa-onnx-c-api.dylib \
    @loader_path/lib/nano/libsherpa-onnx-c-api.dylib funasr-nano-sidecar
install_name_tool -id @loader_path/libsherpa-onnx-c-api.dylib \
    lib/nano/libsherpa-onnx-c-api.dylib
install_name_tool -change @rpath/libonnxruntime.1.27.0.dylib \
    @loader_path/libonnxruntime.1.27.0.dylib \
    lib/nano/libsherpa-onnx-c-api.dylib
install_name_tool -id @loader_path/libonnxruntime.1.27.0.dylib \
    lib/nano/libonnxruntime.1.27.0.dylib

echo "=== Signing packaged Mach-O files ==="
# The hardened runtime evaluates com.apple.security.device.audio-input per PROCESS, and funasr is
# the process that opens the microphone — the Workbench app bundle carrying the entitlement does
# nothing for a binary it merely spawns. This is also the only place it can be attached: Workbench's
# signMacOwnedTree re-signs a vendored Mach-O only when it fails the Developer ID + hardened runtime
# gate, so anything signed correctly here is left exactly as it leaves this script.
# The Nano sidecar is included because which process owns capture in the nano path is not settled;
# the entitlement is inert on a binary that never records.
ENTITLEMENTS="$(mktemp -t funasr-entitlements)"
cat > "$ENTITLEMENTS" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.device.audio-input</key>
  <true/>
</dict>
</plist>
PLIST
trap 'rm -f "$ENTITLEMENTS"' EXIT

while IFS= read -r candidate; do
    if file "$candidate" | grep -q 'Mach-O'; then
        if [ "$ALLOW_UNSIGNED_INTERNAL" -eq 1 ]; then
            codesign --force --sign - --timestamp=none "$candidate"
        else
            case "$(basename "$candidate")" in
                funasr|funasr-nano-sidecar)
                    codesign --force --options runtime --timestamp \
                        --entitlements "$ENTITLEMENTS" --sign "$SIGNING_IDENTITY" "$candidate"
                    ;;
                *)
                    codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY" "$candidate"
                    ;;
            esac
            signing_details="$(codesign -dv --verbose=4 "$candidate" 2>&1)"
            printf '%s\n' "$signing_details" | grep -F 'Authority=Developer ID Application:' >/dev/null
            printf '%s\n' "$signing_details" | grep -F "TeamIdentifier=$SIGNING_TEAM_ID" >/dev/null
            printf '%s\n' "$signing_details" | grep -F 'Timestamp=' >/dev/null
            printf '%s\n' "$signing_details" | grep -E 'flags=0x[0-9a-fA-F]*10000\(runtime\)' >/dev/null
            if [ "$(basename "$candidate")" = funasr ]; then
                codesign -d --entitlements - --xml "$candidate" 2>/dev/null \
                    | grep -F 'com.apple.security.device.audio-input' >/dev/null
            fi
        fi
    fi
done < <(find "$STAGE" -type f | sort)

echo "=== Verifying native containment ==="
while IFS= read -r candidate; do
    if ! file "$candidate" | grep -q 'Mach-O.*arm64'; then
        echo "Packaged native file is not arm64 Mach-O: $candidate" >&2
        exit 1
    fi
    codesign --verify --strict "$candidate"
    while IFS= read -r dependency; do
        case "$dependency" in
            /System/Library/*|/usr/lib/*)
                ;;
            @loader_path/*)
                relative_dependency="${dependency#@loader_path/}"
                if [ ! -e "$(dirname "$candidate")/$relative_dependency" ]; then
                    echo "Broken package-local dependency in $candidate: $dependency" >&2
                    exit 1
                fi
                ;;
            *)
                echo "Non-contained dependency in $candidate: $dependency" >&2
                exit 1
                ;;
        esac
    done < <(otool -L "$candidate" | tail -n +2 | awk '{print $1}')
done < <(
    find "$STAGE" -type f \( -name 'funasr' -o -name 'funasr-nano-sidecar' -o -name '*.dylib' \) | sort
)

echo "=== Verifying ==="
otool -L funasr | head -10
echo "..."
echo "=== Copying config ==="
cp "$REPO_ROOT/config.json" "$STAGE/"
cd "$REPO_ROOT"

echo "=== Copying licenses ==="
cp .deps/funasr/LICENSE "$STAGE/licenses/FunASR-LICENSE.txt" 2>/dev/null || true
cp .deps/3d-speaker/LICENSE "$STAGE/licenses/3D-Speaker-LICENSE.txt" 2>/dev/null || true
cp .deps/onnxruntime-osx-arm64-1.16.1/LICENSE "$STAGE/licenses/ONNX-Runtime-LICENSE.txt" 2>/dev/null || true
cp "$WEBRTC_NOTICES/LICENSE" "$STAGE/licenses/WebRTC-LICENSE.txt"
cp "$WEBRTC_NOTICES/PATENTS" "$STAGE/licenses/WebRTC-PATENTS.txt"
cp "$NANO_ROOT/source/LICENSE" "$STAGE/licenses/sherpa-onnx-LICENSE.txt"

# Sparkle's ShipIt removes quarantine attributes while installing updates. Every
# regular file must therefore remain writable by the owner; preserve all other
# mode bits, including the executable bits on the two launchers.
find "$STAGE" -type f -exec chmod u+w {} +

echo ""
echo "=== Package ready at $STAGE ==="
echo "Size: $(du -sh "$STAGE" | cut -f1)"

echo "=== Creating release archive ==="
rm -f "$ARCHIVE" "$MANIFEST"
COPYFILE_DISABLE=1 tar -C "$ARTIFACTS" -czf "$ARCHIVE" "$(basename "$STAGE")"
python3 scripts/funasr_release.py build \
    --package-root "$STAGE" \
    --archive "$ARCHIVE" \
    --version "$VERSION" \
    --source-commit "$(git rev-parse HEAD)" \
    --platform darwin-arm64 \
    --output "$MANIFEST"
python3 scripts/funasr_release.py verify \
    --archive "$ARCHIVE" \
    --manifest "$MANIFEST"

echo "Release archive: $ARCHIVE"
echo "Release manifest: $MANIFEST"

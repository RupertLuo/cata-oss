#!/usr/bin/env bash

set -euo pipefail

readonly SQUIRREL_MAC_COMMIT="c4a95b0ca79af353f1f90aa440ac4ea159c0bd9d"

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <electron-frameworks-directory> <output-Squirrel.framework>" >&2
  exit 2
fi

readonly electron_frameworks="$1"
readonly output_framework="$2"
readonly old_framework="$electron_frameworks/Squirrel.framework"
readonly old_binary="$old_framework/Versions/A/Squirrel"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "The streaming Squirrel framework must be built on Apple Silicon macOS." >&2
  exit 1
fi

for command in git xcrun nm comm awk sort grep; do
  command -v "$command" >/dev/null || {
    echo "Missing required command: $command" >&2
    exit 1
  }
done

test -f "$old_binary" || {
  echo "Electron's Squirrel binary was not found: $old_binary" >&2
  exit 1
}
test -d "$electron_frameworks/Mantle.framework" || {
  echo "Electron's Mantle.framework was not found." >&2
  exit 1
}
test -d "$electron_frameworks/ReactiveObjC.framework" || {
  echo "Electron's ReactiveObjC.framework was not found." >&2
  exit 1
}

build_root="$(mktemp -d "${TMPDIR:-/tmp}/catalyst-squirrel.XXXXXX")"
trap 'rm -rf "$build_root"' EXIT

source_root="$build_root/source"
object_root="$build_root/objects"
include_root="$build_root/include"
mkdir -p "$object_root" "$include_root/Mantle" "$include_root/ReactiveObjC"

git clone --quiet --filter=blob:none --no-checkout \
  https://github.com/Squirrel/Squirrel.Mac.git "$source_root"
git -C "$source_root" checkout --quiet --detach "$SQUIRREL_MAC_COMMIT"

actual_commit="$(git -C "$source_root" rev-parse HEAD)"
if [[ "$actual_commit" != "$SQUIRREL_MAC_COMMIT" ]]; then
  echo "Unexpected Squirrel commit: $actual_commit" >&2
  exit 1
fi

git -C "$source_root" submodule update --init --depth 1 \
  Carthage/Checkouts/Mantle \
  Carthage/Checkouts/ReactiveObjC

link_headers() {
  local source_directory="$1"
  local destination_directory="$2"
  while IFS= read -r -d '' header; do
    ln -sf "$header" "$destination_directory/$(basename "$header")"
  done < <(find "$source_directory" -type f -name '*.h' -print0)
}

link_headers "$source_root/Carthage/Checkouts/Mantle/Mantle/include" "$include_root/Mantle"
link_headers "$source_root/Carthage/Checkouts/Mantle/Mantle/extobjc/include" "$include_root/Mantle"
link_headers "$source_root/Carthage/Checkouts/ReactiveObjC/ReactiveObjC" "$include_root/ReactiveObjC"

readonly squirrel_sources=(
  "NSBundle+SQRLVersionExtensions.m"
  "NSError+SQRLVerbosityExtensions.m"
  "NSProcessInfo+SQRLVersionExtensions.m"
  "RACSignal+SQRLTransactionExtensions.m"
  "SQRLAuthorization.m"
  "SQRLCodeSignature.m"
  "SQRLDirectoryManager.m"
  "SQRLDownloadedUpdate.m"
  "SQRLDownloader.m"
  "SQRLShipItLauncher.m"
  "SQRLShipItRequest.m"
  "SQRLUpdate.m"
  "SQRLUpdater.m"
  "SQRLZipArchiver.m"
)

readonly compile_flags=(
  -arch arm64
  -mmacosx-version-min=11.0
  -fobjc-arc
  -fobjc-weak
  -fmodules
  -fPIC
  -I "$source_root/Squirrel"
  -I "$include_root"
  -F "$electron_frameworks"
)

objects=()
for source_name in "${squirrel_sources[@]}"; do
  object="$object_root/${source_name%.m}.o"
  xcrun clang "${compile_flags[@]}" \
    -c "$source_root/Squirrel/$source_name" \
    -o "$object"
  objects+=("$object")
done

new_binary="$build_root/Squirrel"
xcrun clang -dynamiclib \
  -arch arm64 \
  -mmacosx-version-min=11.0 \
  -install_name '@rpath/Squirrel.framework/Squirrel' \
  -F "$electron_frameworks" \
  -framework AppKit \
  -framework Foundation \
  -framework IOKit \
  -framework Security \
  -framework ServiceManagement \
  -framework UniformTypeIdentifiers \
  -framework Mantle \
  -framework ReactiveObjC \
  "${objects[@]}" \
  -o "$new_binary"

old_symbols="$build_root/old.symbols"
new_symbols="$build_root/new.symbols"
missing_symbols="$build_root/missing.symbols"
nm -gU "$old_binary" | awk '{ print $NF }' | sort -u > "$old_symbols"
nm -gU "$new_binary" | awk '{ print $NF }' | sort -u > "$new_symbols"
comm -23 "$old_symbols" "$new_symbols" > "$missing_symbols"
missing_count="$(wc -l < "$missing_symbols" | tr -d '[:space:]')"
echo "MISSING_EXPORTED_SYMBOLS=$missing_count"
if [[ "$missing_count" != "0" ]]; then
  cat "$missing_symbols" >&2
  exit 1
fi

grep -Fq '_OBJC_CLASS_$_SQRLDownloader' "$new_symbols"
grep -Fq '_OBJC_CLASS_$_SQRLDownloadProgress' "$new_symbols"

rm -rf "$output_framework"
mkdir -p "$(dirname "$output_framework")"
cp -R -P "$old_framework" "$output_framework"
rm -rf "$output_framework/Versions/A/_CodeSignature"
cp "$new_binary" "$output_framework/Versions/A/Squirrel"
chmod 755 "$output_framework/Versions/A/Squirrel"

smoke_source="$build_root/smoke.m"
smoke_binary="$build_root/smoke"
cat > "$smoke_source" <<'EOF'
#import <Foundation/Foundation.h>
#import <dlfcn.h>

int main(void) {
  @autoreleasepool {
    void *handle = dlopen("Squirrel.framework/Squirrel", RTLD_NOW | RTLD_LOCAL);
    if (handle == NULL) {
      fprintf(stderr, "%s\n", dlerror());
      return 2;
    }
    if (NSClassFromString(@"SQRLUpdater") == Nil) return 3;
    if (NSClassFromString(@"SQRLDownloader") == Nil) return 4;
    if (NSClassFromString(@"SQRLDownloadProgress") == Nil) return 5;
    return 0;
  }
}
EOF
xcrun clang -arch arm64 -mmacosx-version-min=11.0 \
  -framework Foundation "$smoke_source" -o "$smoke_binary"
(
  cd "$(dirname "$output_framework")"
  DYLD_FRAMEWORK_PATH="$(dirname "$output_framework"):$electron_frameworks" "$smoke_binary"
)

echo "Built streaming Squirrel.framework from $SQUIRREL_MAC_COMMIT"

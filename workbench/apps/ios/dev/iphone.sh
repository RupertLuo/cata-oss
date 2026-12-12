#!/bin/bash
# iPhone builds and installation. Signing remains managed by Xcode/Keychain.
set -euo pipefail
cd "$(dirname "$0")/.."

action="${1:-doctor}"
case "$action" in
  doctor|unsigned|install|adhoc) ;;
  *) echo "Usage: bash dev/iphone.sh [doctor|unsigned|install|adhoc]" >&2; exit 2 ;;
esac

if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
if ! xcodebuild -version; then
  echo "Full Xcode is required. Command Line Tools cannot build iPhone apps." >&2
  exit 1
fi
if [[ "$action" == doctor ]]; then
  xcodebuild -showsdks
  security find-identity -v -p codesigning
  xcrun devicectl list devices
  xcodebuild -project Cata.xcodeproj -scheme Cata -showdestinations
  exit 0
fi

output="$PWD/DerivedData/iPhone"
common=(-project Cata.xcodeproj -scheme Cata -derivedDataPath "$output/build")
if [[ "$action" == unsigned ]]; then
  # A genuine arm64 iOS build for later signing, never represented as installable.
  xcodebuild "${common[@]}" -configuration Debug -destination 'generic/platform=iOS' \
    CODE_SIGNING_ALLOWED=NO build
  echo "Unsigned iOS app: $output/build/Build/Products/Debug-iphoneos/Cata.app"
  echo "This app still needs an Apple signature and device provisioning before installation."
  exit 0
fi

: "${CATA_APPLE_TEAM_ID:?Set the Apple Team ID shown in Xcode Signing & Capabilities.}"
: "${CATA_MOBILE_SERVICE_URL:?Set a trusted HTTPS service origin reachable from the iPhone.}"
if [[ ! "$CATA_APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "Invalid Apple Team ID." >&2; exit 2
fi
if [[ ! "$CATA_MOBILE_SERVICE_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]]; then
  echo "The phone needs an HTTPS origin, with no credentials, path, or query." >&2; exit 2
fi
bundle="${CATA_BUNDLE_ID:-app.cata.mobile}"
if [[ ! "$bundle" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
  echo "Invalid bundle identifier." >&2; exit 2
fi
# Keep xcconfig's // comment parser from swallowing the URL.
service="${CATA_MOBILE_SERVICE_URL/https:\/\//https:\/\$()\/}"
signing=("DEVELOPMENT_TEAM=$CATA_APPLE_TEAM_ID" "PRODUCT_BUNDLE_IDENTIFIER=$bundle"
  "CATA_SERVICE_URL=$service" -allowProvisioningUpdates)

if [[ "$action" == install ]]; then
  : "${CATA_IPHONE_ID:?Set the connected iPhone UDID from the Xcode destinations shown by doctor.}"
  xcodebuild "${common[@]}" -configuration Debug -destination "id=$CATA_IPHONE_ID" \
    "${signing[@]}" -allowProvisioningDeviceRegistration build
  app="$output/build/Build/Products/Debug-iphoneos/Cata.app"
  codesign --verify --deep --strict "$app"
  test -f "$app/embedded.mobileprovision"
  xcrun devicectl device install app --device "$CATA_IPHONE_ID" "$app"
  xcrun devicectl device process launch --device "$CATA_IPHONE_ID" "$bundle"
else
  # Ad Hoc is signed registered-device distribution. It is not codesign -s -.
  configuration="${CATA_BUILD_CONFIGURATION:-Release}"
  if [[ "$configuration" != Debug && "$configuration" != Release ]]; then
    echo "CATA_BUILD_CONFIGURATION must be Debug or Release." >&2; exit 2
  fi
  archive="$output/Cata.xcarchive"
  xcodebuild "${common[@]}" -configuration "$configuration" -destination 'generic/platform=iOS' \
    "${signing[@]}" -archivePath "$archive" archive
  options="$output/ExportOptions.plist"
  /usr/bin/plutil -create xml1 "$options"
  /usr/bin/plutil -insert method -string release-testing "$options"
  /usr/bin/plutil -insert teamID -string "$CATA_APPLE_TEAM_ID" "$options"
  /usr/bin/plutil -insert signingStyle -string automatic "$options"
  /usr/bin/plutil -insert destination -string export "$options"
  xcodebuild -exportArchive -archivePath "$archive" -exportPath "$output/AdHoc" \
    -exportOptionsPlist "$options" -allowProvisioningUpdates
  test -f "$output/AdHoc/Cata.ipa"
  echo "Signed Ad Hoc package: $output/AdHoc/Cata.ipa"
fi

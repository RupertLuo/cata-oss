#!/bin/bash
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"
: "${APPLE_CERTIFICATE_P12_BASE64:?APPLE_CERTIFICATE_P12_BASE64 is required}"
: "${APPLE_CERTIFICATE_PASSWORD:?APPLE_CERTIFICATE_PASSWORD is required}"
: "${APPLE_API_KEY_P8_BASE64:?APPLE_API_KEY_P8_BASE64 is required}"
: "${APPLE_API_KEY_ID:?APPLE_API_KEY_ID is required}"
: "${APPLE_API_ISSUER:?APPLE_API_ISSUER is required}"
: "${APPLE_SIGNING_IDENTITY:?APPLE_SIGNING_IDENTITY is required}"

signing_keychain="$RUNNER_TEMP/catalyst-runtime-signing.keychain-db"
signing_p12="$RUNNER_TEMP/catalyst-runtime-signing.p12"
notarization_key="$RUNNER_TEMP/AuthKey_${APPLE_API_KEY_ID}.p8"
original_keychains="$RUNNER_TEMP/catalyst-runtime-original-keychains.txt"
{
  echo "CATALYST_SIGNING_KEYCHAIN=$signing_keychain"
  echo "CATALYST_ORIGINAL_KEYCHAINS=$original_keychains"
  echo "APPLE_API_KEY=$notarization_key"
  echo "APPLE_API_KEY_ID=$APPLE_API_KEY_ID"
  echo "APPLE_API_ISSUER=$APPLE_API_ISSUER"
  echo "CSC_KEYCHAIN=$signing_keychain"
} >> "$GITHUB_ENV"
keychain_password="$(openssl rand -hex 32)"
echo "::add-mask::$keychain_password"

security list-keychains -d user > "$original_keychains"
printf '%s' "$APPLE_CERTIFICATE_P12_BASE64" | base64 -D > "$signing_p12"
printf '%s' "$APPLE_API_KEY_P8_BASE64" | base64 -D > "$notarization_key"
chmod 600 "$signing_p12" "$notarization_key"
security create-keychain -p "$keychain_password" "$signing_keychain"
security set-keychain-settings -lut 21600 "$signing_keychain"
security unlock-keychain -p "$keychain_password" "$signing_keychain"
security import "$signing_p12" -k "$signing_keychain" -P "$APPLE_CERTIFICATE_PASSWORD" \
  -T /usr/bin/codesign -T /usr/bin/security
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$signing_keychain"

current_keychains=("$signing_keychain")
while IFS= read -r keychain; do
  keychain="${keychain#"${keychain%%[![:space:]]*}"}"
  keychain="${keychain%"${keychain##*[![:space:]]}"}"
  current_keychains+=("${keychain//\"/}")
done < "$original_keychains"
security list-keychains -d user -s "${current_keychains[@]}"
rm -f "$signing_p12"

security find-identity -v -p codesigning "$signing_keychain" | grep -F "$APPLE_SIGNING_IDENTITY"

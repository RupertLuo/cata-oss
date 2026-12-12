#!/bin/sh
# Sets the five Apple secrets desktop-release-macos.yml reads, from a Mac that already holds the
# Developer ID identity. Run it on the mac worker.
#
# Nothing secret is printed, written to the shell history, or left on disk: the .p12 is exported to
# a mode-600 temp file that is removed on exit, and `gh secret set` reads each value from stdin
# rather than from an argument, so it never appears in the process list either.
#
# The secrets live on the `desktop-release` ENVIRONMENT, not the repository — that is what the
# workflow's `environment: desktop-release` scopes them to, and a repository-level secret of the
# same name would not be visible to it.

set -eu

REPO=RupertLuo/catalyst-workbench-private
ENVIRONMENT=desktop-release
TEAM_ID=7N3UL8HT6W

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
umask 077

command -v gh >/dev/null || { echo "gh is required" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "run gh auth login first" >&2; exit 1; }

identity=$(security find-identity -v -p codesigning | grep "Developer ID Application" | grep "$TEAM_ID" | head -1)
[ -n "$identity" ] || { echo "no Developer ID Application identity for team $TEAM_ID in the keychain" >&2; exit 1; }
echo "signing identity: $identity"

# `security export` prompts for the export password on the terminal and never echoes it. Choosing a
# random one keeps a human-memorable password out of the process entirely — the workflow only needs
# it to re-import, and it goes straight into the secret below.
p12_password=$(openssl rand -base64 24)
p12="$work/developer-id.p12"
echo
echo "macOS will ask for your LOGIN keychain password to allow the export."
security export -k login.keychain-db -t identities -f pkcs12 -P "$p12_password" -o "$p12"

printf '%s' "App Store Connect API key (.p8) path: "
read -r p8_path
p8_path=$(eval echo "$p8_path")
[ -f "$p8_path" ] || { echo "no such file: $p8_path" >&2; exit 1; }

printf '%s' "API Key ID (the XXXXXXXXXX in AuthKey_XXXXXXXXXX.p8): "
read -r key_id
printf '%s' "API Issuer ID (uuid from App Store Connect): "
read -r issuer_id

set_secret() {
    # stdin, not an argument: an argument would be visible in ps and in the shell history.
    printf '%s' "$2" | gh secret set "$1" --repo "$REPO" --env "$ENVIRONMENT"
    echo "  set $1"
}

echo
echo "setting secrets on $REPO environment $ENVIRONMENT"
set_secret APPLE_CERTIFICATE_P12_BASE64 "$(base64 < "$p12")"
set_secret APPLE_CERTIFICATE_PASSWORD "$p12_password"
set_secret APPLE_API_KEY_P8_BASE64 "$(base64 < "$p8_path")"
set_secret APPLE_API_KEY_ID "$key_id"
set_secret APPLE_API_ISSUER "$issuer_id"

echo
echo "done. verify with:"
echo "  gh secret list --repo $REPO --env $ENVIRONMENT"

#!/usr/bin/env bash
# Signed + notarized release build of Halftones.app / .dmg.
#
# Needs, on this Mac:
#   - the "Developer ID Application" certificate in the login keychain
#   - a Keychain entry named "halftones-notary": account = Apple ID email,
#     password = an app-specific password, created with
#       security add-generic-password -s halftones-notary -a <apple-id> -w
#
# Tauri signs with APPLE_SIGNING_IDENTITY, then notarizes and staples the app
# when APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID are set. It only signs the .dmg,
# so that gets notarized and stapled here.
set -euo pipefail

SERVICE=halftones-notary
TEAM_ID=DAXPV2F85V

if ! security find-generic-password -s "$SERVICE" >/dev/null 2>&1; then
  echo "No '$SERVICE' Keychain entry; see the comment at the top of $0" >&2
  exit 1
fi

APPLE_SIGNING_IDENTITY=$(security find-identity -v -p codesigning \
  | sed -n "s/.*\"\(Developer ID Application: .* ($TEAM_ID)\)\"/\1/p" | head -1)
if [ -z "$APPLE_SIGNING_IDENTITY" ]; then
  echo "No Developer ID Application certificate for team $TEAM_ID in the keychain" >&2
  exit 1
fi

APPLE_ID=$(security find-generic-password -s "$SERVICE" \
  | sed -n 's/.*"acct"<blob>="\(.*\)"/\1/p')
APPLE_PASSWORD=$(security find-generic-password -s "$SERVICE" -w)
APPLE_TEAM_ID=$TEAM_ID
export APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID

npm run tauri:build

VERSION=$(node -p "require('./package.json').version")
DMG=$(ls src-tauri/target/release/bundle/dmg/Halftones_"$VERSION"_*.dmg)
xcrun notarytool submit "$DMG" --wait \
  --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
xcrun stapler staple "$DMG"

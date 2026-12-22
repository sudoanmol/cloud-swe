#!/bin/bash
# Path: ios/scripts/install-on-phone.sh
# Used by: none; run by hand (ios/scripts/install-on-phone.sh [udid]).
# Purpose: Builds the app (Release, development-signed) and installs and opens it on a paired iPhone, by cable or Wi-Fi.

set -euo pipefail

ios="$(cd "$(dirname "$0")/.." && pwd)"
build="$HOME/Library/Caches/cloud-swe-phone-build"

# The address of your server, such as https://<machine>.<tailnet>.ts.net:8787. Git ignores the file.
[ -s "$ios/.server-url" ] || { echo "Put your server's address in ios/.server-url first." >&2; exit 1; }
server="$(cat "$ios/.server-url")"

# The first paired physical iPhone, unless a UDID is given. A device UDID is 8 and 16 hex digits.
udid="${1:-$(xcrun devicectl list devices 2>/dev/null | grep 'physical' | grep -E 'available|connected' |
  grep -oE '[0-9A-F]{8}-[0-9A-F]{16}' | head -1 || true)}"
[ -n "$udid" ] || { echo "No paired iPhone found. Pair it once in Xcode (Window > Devices and Simulators)." >&2; exit 1; }

xcodebuild -project "$ios/CloudSWE.xcodeproj" -scheme CloudSWE -configuration Release \
  -destination "id=$udid" -derivedDataPath "$build" -allowProvisioningUpdates -quiet \
  CLOUD_SWE_SERVER="$server" build

xcrun devicectl device install app --device "$udid" "$build/Build/Products/Release-iphoneos/CloudSWE.app"
# A first install on a phone opens only after Settings > General > VPN & Device Management > Trust.
xcrun devicectl device process launch --device "$udid" com.anmolhurkat.CloudSWE

#!/bin/bash
# Path: ios/scripts/app-icon.sh
# Used by: none; run by hand after editing ios/design/app-icon/*.svg.
# Purpose: Renders the app icon's light, dark and tinted sources into AppIcon.appiconset as 1024-point PNGs.

set -euo pipefail

ios="$(cd "$(dirname "$0")/.." && pwd)"
out="$ios/CloudSWE/Assets.xcassets/AppIcon.appiconset"

for look in light dark tinted; do
  rsvg-convert --width 1024 --height 1024 "$ios/design/app-icon/$look.svg" --output "$out/AppIcon-$look.png"
  # The App Store refuses an icon with an alpha channel. Each source fills its square, so rsvg writes plain RGB.
  file "$out/AppIcon-$look.png" | grep -q 'RGB,' || { echo "AppIcon-$look.png has an alpha channel" >&2; exit 1; }
done

echo "Rendered the light, dark and tinted icons into $out"

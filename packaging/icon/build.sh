#!/bin/bash
# Draws the icon and writes every format that the apps need. Runs on macOS.
# Needs rsvg-convert (librsvg) and magick (ImageMagick).
set -euo pipefail
cd "$(dirname "$0")"
node draw.mjs
out=../../src-tauri/icons
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"

# The drawing for a size: draw <pixels> <file> [-macos]
draw() {
  local source="icon${3:-}.svg"
  if [ "$1" -le 48 ]; then source="icon${3:-}-small.svg"; fi
  if [ "$1" -le 16 ]; then source=icon-16.svg; fi
  rsvg-convert -w "$1" -h "$1" "$source" -o "$2"
}

for size in 32 64 128 256 512; do draw $size "$out/${size}x${size}.png"; done
mv "$out/256x256.png" "$out/128x128@2x.png"
mv "$out/512x512.png" "$out/icon.png"

for size in 16 24 32 48 64 256; do draw $size "$work/$size.png"; done
magick "$work"/{16,24,32,48,64,256}.png "$out/icon.ico"

mkdir "$work/icon.iconset"
for size in 16 32 128 256 512; do
  draw $size "$work/icon.iconset/icon_${size}x${size}.png" -macos
  draw $((size * 2)) "$work/icon.iconset/icon_${size}x${size}@2x.png" -macos
done
iconutil -c icns "$work/icon.iconset" -o "$out/icon.icns"

# The menu bar of macOS uses only the alpha channel.
rsvg-convert -w 44 -h 44 tray-macos.svg -o "$out/tray-macos.png"

android=../../src-tauri/gen/android/app/src/main/res
if [ -d "$android" ]; then
  for entry in mdpi:48:108 hdpi:72:162 xhdpi:96:216 xxhdpi:144:324 xxxhdpi:192:432; do
    IFS=: read -r density legacy adaptive <<<"$entry"
    folder="$android/mipmap-$density"
    mkdir -p "$folder"
    draw "$legacy" "$folder/ic_launcher.png"
    cp "$folder/ic_launcher.png" "$folder/ic_launcher_round.png"
    rsvg-convert -w "$adaptive" -h "$adaptive" icon-android.svg -o "$folder/ic_launcher_foreground.png"
  done
fi

ios=../../src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset
if [ -d "$ios" ]; then
  for file in "$ios"/*.png; do
    # The App Store does not accept an alpha channel.
    size=$(magick identify -format %w "$file")
    rsvg-convert -w "$size" -h "$size" icon-ios.svg | magick - -background '#386649' -alpha remove -alpha off "PNG24:$file"
  done
fi

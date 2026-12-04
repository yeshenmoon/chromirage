#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
app="Local Chromium.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" .module-cache
cp Info.plist "$app/Contents/Info.plist"
if [ "$#" -gt 1 ]; then
  echo "Usage: $0 [relative-browser-bundle-path]" >&2
  exit 2
fi
if [ "$#" -eq 1 ]; then
  case "$1" in
    /*|*../*|*/..|..)
      echo "Error: browser bundle path must be relative to Contents/Resources without '..'" >&2
      exit 2
      ;;
  esac
  plutil -replace LocalChromiumBrowserBundle -string "$1" "$app/Contents/Info.plist"
fi
plutil -lint "$app/Contents/Info.plist"
xcrun swiftc -parse-as-library -swift-version 5 -target arm64-apple-macos14 -module-cache-path "$PWD/.module-cache" -O main.swift -o "$app/Contents/MacOS/LocalChromium"

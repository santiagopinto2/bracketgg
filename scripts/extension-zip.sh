#!/bin/sh
# Zips extension/ for the Chrome Web Store, Edge Add-ons, and Firefox Add-ons: one file for all three,
# with manifest.json at its top. The README stays out.
#
#   sh scripts/extension-zip.sh [out dir]      writes <out dir>/bracketgg-extension-<version>.zip (default: dist/extension)
set -eu
cd "$(dirname "$0")/.."
out=${1:-dist/extension}
version=$(node -p "require('./extension/manifest.json').version")
mkdir -p "$out"
file="$(cd "$out" && pwd)/bracketgg-extension-$version.zip"
rm -f "$file"
(cd extension && zip -q -r -X "$file" . -x README.md -x '.*' -x '*/.*')
echo "$file"

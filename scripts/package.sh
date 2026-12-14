#!/usr/bin/env bash
# Builds the installable zip: one folder with plugin.toml at its root, ready to drop into
# Rune's plugins directory. Upload it to the release with:
#   gh release upload v<version> dist/openbudget.zip
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(sed -n 's/^version = "\(.*\)"/\1/p' plugin.toml)
stage=$(mktemp -d)
mkdir -p "$stage/OpenBudget"
cp plugin.toml init.js test.cjs README.md LICENSE "$stage/OpenBudget/"
cp -R icons "$stage/OpenBudget/"

mkdir -p dist
rm -f "dist/openbudget.zip" "dist/openbudget-$version.zip"
(cd "$stage" && zip -qr "$OLDPWD/dist/openbudget-$version.zip" OpenBudget)
cp "dist/openbudget-$version.zip" "dist/openbudget.zip"
rm -rf "$stage"
echo "dist/openbudget.zip  <-  version $version"
unzip -l "dist/openbudget.zip" | tail -4

#!/usr/bin/env bash
# Builds the installable zip: one folder with plugin.toml at its root, ready to drop into
# Rune's plugins directory. Upload it to the release with:
#   gh release upload v<version> dist/go-budget.zip
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(sed -n 's/^version = "\(.*\)"/\1/p' plugin.toml)
stage=$(mktemp -d)
mkdir -p "$stage/oc-budget-rune"
cp plugin.toml init.js test.cjs README.md LICENSE "$stage/oc-budget-rune/"
cp -R icons "$stage/oc-budget-rune/"

mkdir -p dist
rm -f "dist/go-budget.zip" "dist/go-budget-$version.zip"
(cd "$stage" && zip -qr "$OLDPWD/dist/go-budget-$version.zip" oc-budget-rune)
cp "dist/go-budget-$version.zip" "dist/go-budget.zip"
rm -rf "$stage"
echo "dist/go-budget.zip  <-  version $version"
unzip -l "dist/go-budget.zip" | tail -4

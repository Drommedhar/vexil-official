#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT/dist"
REPO="Drommedhar/vexil-official"
VERSION=""
SKIP_BUILD=0
SKIP_TESTS=0
DRAFT=0
PRERELEASE=0
NOTES=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --draft) DRAFT=1; shift ;;
    --prerelease) PRERELEASE=1; shift ;;
    --notes) NOTES="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI (gh) was not found on PATH." >&2
  exit 1
fi

cd "$ROOT"

if [[ -z "$VERSION" ]]; then
  VERSION="$(node -e "const fs=require('fs'); const m=fs.readFileSync('packages/vs-extension/source.extension.vsixmanifest','utf8').match(/Identity[^>]*Version=\"([^\"]+)\"/); console.log(m ? m[1] : JSON.parse(fs.readFileSync('packages/extension/package.json','utf8')).version);")"
fi

CLEAN_VERSION="${VERSION#v}"
TAG="v$CLEAN_VERSION"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "Building Vexil $CLEAN_VERSION for macOS..."
  ./node_modules/.bin/tsc -p packages/shared/tsconfig.json
  ./node_modules/.bin/tsc -p packages/core/tsconfig.json
  ./packages/webview/node_modules/.bin/vite build packages/webview
  node packages/extension/esbuild.mjs
  ./node_modules/.bin/tsc --noEmit -p packages/shared/tsconfig.json
  ./node_modules/.bin/tsc --noEmit -p packages/core/tsconfig.json
  ./node_modules/.bin/tsc --noEmit -p packages/webview/tsconfig.json
  ./node_modules/.bin/tsc --noEmit -p packages/extension/tsconfig.json
  if [[ "$SKIP_TESTS" -eq 0 ]]; then
    ./node_modules/.bin/vitest run --maxWorkers=2
  fi
  rm -rf "$OUT_DIR"
  bash "$ROOT/scripts/build-installer-macos.sh" --version "$CLEAN_VERSION" --skip-node-build
fi

# Create macOS-specific VSIX copy so uploading Windows VSIX later never overwrites macOS tray VSIX
VSIX_SRC="$OUT_DIR/vexil-harness-$CLEAN_VERSION.vsix"
VSIX_MAC="$OUT_DIR/vexil-harness-macos-$CLEAN_VERSION.vsix"
if [[ -f "$VSIX_SRC" ]]; then
  cp "$VSIX_SRC" "$VSIX_MAC"
fi

ARTIFACTS=()
for candidate in \
  "$OUT_DIR/VexilSetup-macos-$CLEAN_VERSION.dmg" \
  "$OUT_DIR/VexilSetup-macos-$CLEAN_VERSION.zip" \
  "$OUT_DIR/vexil-helper-macos-$CLEAN_VERSION.zip" \
  "$VSIX_MAC"; do
  if [[ -f "$candidate" ]]; then
    ARTIFACTS+=("$candidate")
  fi
done

if [[ "${#ARTIFACTS[@]}" -eq 0 ]]; then
  echo "No macOS release artifacts found in $OUT_DIR" >&2
  exit 1
fi

if gh release view "$TAG" --repo "$REPO" --json url >/dev/null 2>&1; then
  echo "Release $TAG already exists on $REPO — uploading/replacing macOS artifacts..."
  gh release upload "$TAG" "${ARTIFACTS[@]}" --repo "$REPO" --clobber
else
  echo "Creating GitHub Release $TAG on $REPO..."
  ARGS=(release create "$TAG" "${ARTIFACTS[@]}" --repo "$REPO" --title "Vexil $TAG")
  if [[ -n "$NOTES" ]]; then
    ARGS+=(--notes "$NOTES")
  else
    ARGS+=(--generate-notes)
  fi
  if [[ "$DRAFT" -eq 1 ]]; then ARGS+=(--draft); fi
  if [[ "$PRERELEASE" -eq 1 ]]; then ARGS+=(--prerelease); fi
  gh "${ARGS[@]}"
fi

echo "Published macOS artifacts for Vexil $TAG to https://github.com/$REPO/releases/tag/$TAG"

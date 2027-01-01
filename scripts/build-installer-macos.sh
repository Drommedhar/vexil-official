#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXTENSION="$ROOT/packages/extension"
BUNDLE="$EXTENSION/dist"
INSTALLER_SRC="$ROOT/packages/installer-macos"
OUT_DIR="$ROOT/dist"

SKIP_NODE_BUILD=0
VERSION=""
SKIP_DMG=0
SIGN_IDENTITY="${VEXIL_CODESIGN_IDENTITY:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="$2"
      shift 2
      ;;
    --skip-node-build)
      SKIP_NODE_BUILD=1
      shift
      ;;
    --skip-dmg)
      SKIP_DMG=1
      shift
      ;;
    --sign-identity)
      SIGN_IDENTITY="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

resolve_signing_identity() {
  if [[ -n "$SIGN_IDENTITY" ]]; then
    echo "$SIGN_IDENTITY"
    return
  fi
  local listed
  listed="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  local hash
  hash="$(printf '%s\n' "$listed" | awk '/Developer ID Application/ { print $2; exit }')"
  if [[ -z "$hash" ]]; then
    hash="$(printf '%s\n' "$listed" | awk '/Apple Development/ { print $2; exit }')"
  fi
  echo "$hash"
}

SIGN_IDENTITY="$(resolve_signing_identity)"
if [[ -n "$SIGN_IDENTITY" ]]; then
  echo "Using macOS signing identity: $SIGN_IDENTITY"
else
  echo "No Apple signing identity found in keychain; falling back to ad-hoc signing."
fi

sign_target() {
  local target="$1"
  shift
  if [[ -n "$SIGN_IDENTITY" ]]; then
    codesign --force "$@" --options runtime --timestamp --sign "$SIGN_IDENTITY" "$target"
  else
    codesign --force "$@" --sign - "$target"
  fi
}

# Notarization uses the same variables as Novalist: APPLE_API_KEY (path of the .p8 file),
# APPLE_API_KEY_ID and APPLE_API_ISSUER.
notarize() {
  local result id status
  result="$(xcrun notarytool submit "$1" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" --wait --timeout 30m --output-format json)" || true
  id="$(plutil -extract id raw -o - - <<<"$result" 2>/dev/null || true)"
  status="$(plutil -extract status raw -o - - <<<"$result" 2>/dev/null || true)"
  if [[ "$status" != "Accepted" ]]; then
    echo "Notarization of $1 failed: ${status:-no answer} $result" >&2
    if [[ -n "$id" ]]; then
      xcrun notarytool log "$id" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" >&2 || true
    fi
    return 1
  fi
  echo "Notarized $1"
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-installer-macos.sh must be run on macOS." >&2
  exit 1
fi

cd "$ROOT"

if [[ "$SKIP_NODE_BUILD" -eq 0 ]]; then
  if command -v pnpm >/dev/null 2>&1; then
    pnpm build
  else
    npm run build
  fi
fi

if [[ -z "$VERSION" ]]; then
  VERSION="$(node -e "const fs=require('fs'); const m=fs.readFileSync('packages/vs-extension/source.extension.vsixmanifest','utf8').match(/Identity[^>]*Version=\"([^\"]+)\"/); console.log(m ? m[1] : JSON.parse(fs.readFileSync('packages/extension/package.json','utf8')).version);")"
fi

mkdir -p "$OUT_DIR"

VSCODE_VSIX="$OUT_DIR/vexil-harness-$VERSION.vsix"
HELPER_ZIP="$OUT_DIR/vexil-helper-macos-$VERSION.zip"

if [[ "$SKIP_NODE_BUILD" -eq 0 || ! -f "$VSCODE_VSIX" || ! -f "$HELPER_ZIP" ]]; then
  # Before packaging, so the VSIX holds the signed program too. Notarization checks both.
  if [[ -f "$BUNDLE/VexilTray" ]]; then
    sign_target "$BUNDLE/VexilTray"
  fi
  (
    cd "$EXTENSION"
    if [[ -f "node_modules/@vscode/vsce/vsce" ]]; then
      node node_modules/@vscode/vsce/vsce package "$VERSION" --no-update-package-json --no-dependencies --allow-missing-repository --skip-license --out "$VSCODE_VSIX"
    else
      npx --yes @vscode/vsce package "$VERSION" --no-update-package-json --no-dependencies --allow-missing-repository --skip-license --out "$VSCODE_VSIX"
    fi
  )

  TMP_HELPER="$(mktemp -d)"
  trap 'rm -rf "$TMP_HELPER"' EXIT
  for f in helper.js vexil.js mcp-server.js claude-statusline.js vexil.png; do
    if [[ -f "$BUNDLE/$f" ]]; then
      cp "$BUNDLE/$f" "$TMP_HELPER/"
    fi
  done
  if [[ -f "$BUNDLE/VexilTray" ]]; then
    cp "$BUNDLE/VexilTray" "$TMP_HELPER/"
    chmod +x "$TMP_HELPER/VexilTray"
  fi
  cp "$EXTENSION/HELPER.md" "$TMP_HELPER/"
  rm -f "$HELPER_ZIP"
  (cd "$TMP_HELPER" && zip -q -r "$HELPER_ZIP" .)
  rm -rf "$TMP_HELPER"
  trap - EXIT
fi

APP_DIR="$OUT_DIR/VexilSetup.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources/Payloads"

# Generate PayloadMeta.swift and compile native macOS installer
TMP_BUILD="$(mktemp -d)"
trap 'rm -rf "$TMP_BUILD"' EXIT

cat > "$TMP_BUILD/PayloadMeta.swift" <<EOF
enum PayloadMeta {
    static let version = "$VERSION"
}
EOF

mkdir -p "$TMP_BUILD/modcache"
echo "Compiling VexilSetup.app v$VERSION with swiftc..."
swiftc -O \
  -module-cache-path "$TMP_BUILD/modcache" \
  -framework Cocoa \
  -o "$APP_DIR/Contents/MacOS/VexilSetup" \
  "$TMP_BUILD/PayloadMeta.swift" \
  "$INSTALLER_SRC/SessionInspector.swift" \
  "$INSTALLER_SRC/InstallerEngine.swift" \
  "$INSTALLER_SRC/InstallerUI.swift" \
  "$INSTALLER_SRC/main.swift"

chmod +x "$APP_DIR/Contents/MacOS/VexilSetup"

# Copy payloads and branding assets
cp "$HELPER_ZIP" "$APP_DIR/Contents/Resources/Payloads/helper.zip"
cp "$VSCODE_VSIX" "$APP_DIR/Contents/Resources/Payloads/vscode.vsix"
mkdir -p "$APP_DIR/Contents/Resources/Payloads/caveman"
cp "$ROOT/packages/installer/caveman/"{LICENSE,SKILL.md} "$APP_DIR/Contents/Resources/Payloads/caveman/"
if [[ -f "$EXTENSION/media/vexil.png" ]]; then
  cp "$EXTENSION/media/vexil.png" "$APP_DIR/Contents/Resources/vexil.png"
  # Generate .icns if sips + iconutil are available
  if command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
    ICONSET="$TMP_BUILD/vexil.iconset"
    mkdir -p "$ICONSET"
    for sz in 16 32 64 128 256 512; do
      sips -z "$sz" "$sz" "$EXTENSION/media/vexil.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
      sz2=$((sz * 2))
      sips -z "$sz2" "$sz2" "$EXTENSION/media/vexil.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1 || true
    done
    iconutil -c icns "$ICONSET" -o "$APP_DIR/Contents/Resources/vexil.icns" >/dev/null 2>&1 || true
  fi
fi

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>VexilSetup</string>
    <key>CFBundleIdentifier</key>
    <string>com.vexil.setup</string>
    <key>CFBundleName</key>
    <string>VexilSetup</string>
    <key>CFBundleDisplayName</key>
    <string>Vexil Setup</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>$VERSION</string>
    <key>CFBundleVersion</key>
    <string>$VERSION</string>
    <key>CFBundleIconFile</key>
    <string>vexil</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
EOF

# Code sign VexilSetup.app with developer certificate (or ad-hoc fallback) and verify strictly
if command -v codesign >/dev/null 2>&1; then
  sign_target "$APP_DIR" --deep
  codesign --verify --deep --strict "$APP_DIR"
  echo "Verified code signature for $APP_DIR"
fi

if [[ -n "${APPLE_API_KEY:-}" ]]; then
  ditto -c -k --keepParent "$APP_DIR" "$TMP_BUILD/notarize.zip"
  notarize "$TMP_BUILD/notarize.zip"
  xcrun stapler staple "$APP_DIR"
fi

# Package distributable ZIP
ZIP_OUT="$OUT_DIR/VexilSetup-macos-$VERSION.zip"
rm -f "$ZIP_OUT"
(cd "$OUT_DIR" && zip -q -r "$ZIP_OUT" "VexilSetup.app")
echo "Built macOS installer ZIP: $ZIP_OUT"

# Package distributable DMG if hdiutil is available
if [[ "$SKIP_DMG" -eq 0 ]] && command -v hdiutil >/dev/null 2>&1; then
  DMG_STAGE="$TMP_BUILD/dmg-stage"
  mkdir -p "$DMG_STAGE"
  cp -R "$APP_DIR" "$DMG_STAGE/"
  DMG_OUT="$OUT_DIR/VexilSetup-macos-$VERSION.dmg"
  rm -f "$DMG_OUT"
  if hdiutil create -volname "Vexil Setup $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_OUT" >/dev/null 2>&1; then
    if [[ -n "$SIGN_IDENTITY" ]] && command -v codesign >/dev/null 2>&1; then
      codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_OUT"
    fi
    if [[ -n "${APPLE_API_KEY:-}" ]]; then
      notarize "$DMG_OUT"
      xcrun stapler staple "$DMG_OUT"
      spctl --assess --type open --context context:primary-signature --verbose "$DMG_OUT"
      spctl --assess --type execute --verbose "$APP_DIR"
    fi
    echo "Built macOS installer DMG: $DMG_OUT"
  else
    echo "NOTE: hdiutil could not create DMG in this environment; ZIP installer is ready at $ZIP_OUT"
  fi
fi

echo "Done! App bundle ready at: $APP_DIR"

#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXTENSION="$ROOT/packages/extension"
BUNDLE="$EXTENSION/dist"
CLI="$BUNDLE/vexil.js"
EXT_ID="vexil.vexil-harness"
STORAGE="${1:-$HOME/Library/Application Support/Code/User/globalStorage/$EXT_ID}"

cd "$ROOT"

if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile
  pnpm build
  pnpm typecheck
  pnpm test
else
  echo "pnpm is required for deploy-macos.sh" >&2
  exit 1
fi

CODE_BIN="$(command -v code || true)"
if [[ -z "$CODE_BIN" && -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]]; then
  CODE_BIN="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
fi
if [[ -z "$CODE_BIN" ]]; then
  echo "VS Code CLI (code) was not found." >&2
  exit 1
fi

VERSION="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$EXTENSION/package.json','utf8')).version)")"
CURRENT="$("$CODE_BIN" --list-extensions --show-versions | grep -i "^${EXT_ID}@" | head -n1 || true)"
if [[ -n "$CURRENT" ]]; then
  PREV="${CURRENT#*@}"
  VERSION="$(node -e "
    const a = '$PREV'.split('.').map(Number);
    const b = '$VERSION'.split('.').map(Number);
    const cmp = a[0]-b[0] || a[1]-b[1] || a[2]-b[2];
    console.log(cmp >= 0 ? [a[0], a[1], a[2]+1].join('.') : '$VERSION');
  ")"
fi

"$ROOT/scripts/build-installer-macos.sh" --version "$VERSION" --skip-node-build --skip-dmg

# Inspect active sessions before replacing installed extension
STOPPED_WORKSPACES=()
if [[ -d "$STORAGE/helpers" ]]; then
  for opt in "$STORAGE"/helpers/*/options.json; do
    [[ -f "$opt" ]] || continue
    WS="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).workspaceRoot || '')" "$opt")"
    [[ -n "$WS" ]] || continue
    STATUS_JSON="$(node "$CLI" status "$WS" "$STORAGE" 2>&1 || true)"
    if [[ "$STATUS_JSON" == "No helper running for "* ]]; then
      continue
    fi
    IS_BUSY="$(node -e "const h=JSON.parse(process.argv[1]); console.log(h.busy ? '1' : '0')" "$STATUS_JSON")"
    if [[ "$IS_BUSY" == "1" ]]; then
      echo "Finish pending work in $WS before updating." >&2
      exit 1
    fi
    STOPPED_WORKSPACES+=("$WS")
  done
fi

for ws in "${STOPPED_WORKSPACES[@]:-}"; do
  [[ -n "$ws" ]] || continue
  node "$CLI" stop "$ws" "$STORAGE" || true
done

VSIX="$ROOT/dist/vexil-harness-$VERSION.vsix"
"$CODE_BIN" --install-extension "$VSIX" --force

INSTALLED="$("$CODE_BIN" --locate-extension "$EXT_ID" | tail -n1)"
if [[ -z "$INSTALLED" || ! -f "$INSTALLED/dist/vexil.js" ]]; then
  echo "VS Code did not locate installed Vexil extension." >&2
  exit 1
fi

for ws in "${STOPPED_WORKSPACES[@]:-}"; do
  [[ -n "$ws" ]] || continue
  node "$INSTALLED/dist/vexil.js" start "$ws" "$STORAGE"
done

echo "Vexil $VERSION installed and verified at $INSTALLED/dist/vexil.js"

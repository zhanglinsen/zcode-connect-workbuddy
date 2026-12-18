#!/usr/bin/env bash
# Remove the macOS LaunchAgent and the ZCode providers this bridge added.
# Usage: scripts/macos/uninstall-macos.sh [--region both|cn|global] [--state-dir <path>]
set -euo pipefail

REGION="both"
STATE_DIR="${WORKBUDDY_BRIDGE_HOME:-$HOME/.workbuddy-connect}"
while [ $# -gt 0 ]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
LABEL="com.workbuddy-connect.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"

if [ -f "$PLIST" ]; then
  launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "LaunchAgent removed: $PLIST"
fi

NODE_PATH=""
for cand in "${WORKBUDDY_NODE_PATH:-}" "$(command -v node 2>/dev/null || true)" \
            "$HOME/.workbuddy/binaries/node/versions/"*/bin/node \
            "/opt/homebrew/bin/node" "/usr/local/bin/node" "/usr/bin/node"; do
  [ -n "$cand" ] && [ -x "$cand" ] && { NODE_PATH="$cand"; break; }
done
if [ -n "$NODE_PATH" ] && [ -f "$ROOT/src/cli.ts" ]; then
  "$NODE_PATH" "$ROOT/src/cli.ts" remove --state-dir "$STATE_DIR" --region "$REGION" || true
fi
echo "WorkBuddy providers removed. Desktop login files are untouched."

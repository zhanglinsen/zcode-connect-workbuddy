#!/usr/bin/env bash
# Install the WorkBuddy bridge as a macOS LaunchAgent (log in to start, restart on exit).
#
# Usage: scripts/macos/install-macos.sh [--region auto|cn|global|both] [--port 10108]
#                                       [--state-dir <path>] [--free-only] [--no-register]
set -euo pipefail

REGION="auto"
PORT="10108"
STATE_DIR="${WORKBUDDY_BRIDGE_HOME:-$HOME/.workbuddy-connect}"
FREE_ONLY=0
NO_REGISTER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --free-only) FREE_ONLY=1; shift ;;
    --no-register) NO_REGISTER=1; shift ;;
    -h|--help)
      sed -n '2,5p' "$0"
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

case "$REGION" in
  auto|cn|global|both) ;;
  *) echo "region must be auto, cn, global, or both" >&2; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ENTRY="$ROOT/src/cli.ts"
LABEL="com.workbuddy-connect.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$STATE_DIR"
OUT_LOG="$LOG_DIR/bridge.out.log"
ERR_LOG="$LOG_DIR/bridge.err.log"

[ -f "$ENTRY" ] || { echo "bridge entrypoint missing: $ENTRY" >&2; exit 1; }

# --- locate a Node with type-stripping support (>= 22.18) --------------------
node_ok() {
  [ -x "$1" ] || return 1
  local v major minor
  v="$("$1" --version 2>/dev/null || true)"
  v="${v#v}"
  major="${v%%.*}"
  minor="${v#*.}"; minor="${minor%%.*}"
  [ -n "$major" ] && [ -n "$minor" ] || return 1
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 18 ]; }
}

NODE_PATH=""
for cand in \
  "${WORKBUDDY_NODE_PATH:-}" \
  "$(command -v node 2>/dev/null || true)" \
  "$HOME/.workbuddy/binaries/node/versions/"*/bin/node \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "/usr/bin/node"
do
  [ -n "$cand" ] || continue
  if node_ok "$cand"; then NODE_PATH="$cand"; break; fi
done
[ -n "$NODE_PATH" ] || {
  echo "Node.js 22.18 or newer was not found. Install it from https://nodejs.org/en/download" >&2
  echo "(or point WORKBUDDY_NODE_PATH at an existing node binary), then rerun." >&2
  exit 1
}
echo "node: $NODE_PATH ($("$NODE_PATH" --version))"

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

# --- keep bridge-relevant env in the plist (launchd does not read shell rc) --
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}
ENV_ENTRIES=""
for var in WORKBUDDY_ELECTRON_PATH WORKBUDDY_CN_AUTH_FILE WORKBUDDY_GLOBAL_AUTH_FILE \
           WORKBUDDY_NODE_PATH WORKBUDDY_SHAPE_MAX_BYTES WORKBUDDY_SHAPE_MAX_IMAGES; do
  val="${!var:-}"
  if [ -n "$val" ]; then
    ENV_ENTRIES="$ENV_ENTRIES
    <key>$var</key>
    <string>$(xml_escape "$val")</string>"
  fi
done

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NODE_PATH")</string>
    <string>$(xml_escape "$ENTRY")</string>
    <string>serve</string>
    <string>--state-dir</string>
    <string>$(xml_escape "$STATE_DIR")</string>
    <string>--port</string>
    <string>$PORT</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$OUT_LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$ERR_LOG")</string>$([ -n "$ENV_ENTRIES" ] && printf '\n  <key>EnvironmentVariables</key>\n  <dict>%s\n  </dict>\n' "$ENV_ENTRIES")
</dict>
</plist>
EOF
plutil -lint "$PLIST" >/dev/null
echo "plist: $PLIST"

UID_NUM="$(id -u)"
# Replace any previous instance of this agent, then start it.
launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$PLIST"
launchctl kickstart -k "gui/$UID_NUM/$LABEL"

# --- wait for the bridge to answer /healthz ----------------------------------
HEALTH_URL="http://127.0.0.1:$PORT/healthz"
ready=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "bridge did not become healthy at $HEALTH_URL; check $ERR_LOG" >&2
  exit 1
fi
echo "bridge healthy at http://127.0.0.1:$PORT"

if [ "$NO_REGISTER" -eq 0 ]; then
  ARGS=(install --state-dir "$STATE_DIR" --region "$REGION")
  [ "$FREE_ONLY" -eq 1 ] && ARGS+=(--free-only)
  "$NODE_PATH" "$ENTRY" "${ARGS[@]}"
  echo "restart ZCode to pick up the new provider"
fi

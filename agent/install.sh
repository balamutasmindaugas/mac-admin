#!/usr/bin/env bash
# Installs the host agent as a LaunchAgent. Re-run after changing your shell PATH.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.mac-admin.agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs/mac-admin"
DOMAIN="gui/$(id -u)"
BUN="$(command -v bun || echo /opt/homebrew/bin/bun)"

[[ -x "$BUN" ]] || { echo "bun not found: brew install oven-sh/bun/bun"; exit 1; }

if ! grep -q '^AGENT_TOKEN=' "$ROOT/.env"; then
    echo "AGENT_TOKEN=$(openssl rand -hex 32)" >> "$ROOT/.env"
    echo "Added AGENT_TOKEN to .env (recreate the panel: docker compose up -d panel)"
fi

# Services inherit the agent's PATH, so capture the one an interactive shell sees (pyenv, nvm, ...).
SHELL_PATH="$("${SHELL:-/bin/zsh}" -ic 'printf "%s" "$PATH"' 2>/dev/null | tail -n 1)"

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>$BUN</string>
        <string>run</string>
        <string>$(xml "$ROOT/agent/server.ts")</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$(xml "$ROOT")</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>$(xml "$SHELL_PATH")</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/agent.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/agent.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST" >/dev/null
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in $(seq 1 50); do launchctl print "$DOMAIN/$LABEL" &>/dev/null || break; sleep 0.1; done
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Agent installed: $PLIST (logs: $LOG_DIR/agent.log)"

#!/bin/bash
# Keeps the Mac mini on the latest EDITH from GitHub. launchd runs this every
# 15 minutes (tools/com.edith.update.plist). It only ever fast-forwards main:
# if the Mac is on another branch, has local edits, or main has moved in a way
# that isn't a fast-forward, it logs why and does nothing. After an update it
# installs packages and runs the tests; only if they pass does it restart the
# bridge (and OpenClaw, when skills changed). A failed update alerts Doug.
#
# Settings for the tests: EDITH_REPO, EDITH_UPDATE_LOG, EDITH_RESTART_BRIDGE,
# EDITH_RESTART_GATEWAY, EDITH_ALERT (commands), EDITH_SKIP_INSTALL=1.
set -u
REPO="${EDITH_REPO:-$HOME/edith-agent}"
LOG="${EDITH_UPDATE_LOG:-$HOME/.edith/update.log}"
RESTART_BRIDGE="${EDITH_RESTART_BRIDGE:-launchctl kickstart -k gui/$(id -u)/com.edith.bridge}"
RESTART_GATEWAY="${EDITH_RESTART_GATEWAY:-openclaw gateway restart}"
ALERT="${EDITH_ALERT:-edith notify --title EDITH --priority high}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$LOG"; }
mkdir -p "$(dirname "$LOG")"
cd "$REPO" || { log "repo $REPO missing"; exit 1; }

branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "$branch" != "main" ]; then log "skip: on branch $branch, not main"; exit 0; fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then log "skip: local edits"; exit 0; fi

if ! git fetch --quiet origin main 2>>"$LOG"; then log "skip: fetch failed"; exit 0; fi
before="$(git rev-parse HEAD)"
remote="$(git rev-parse origin/main)"
[ "$before" = "$remote" ] && exit 0
if ! git merge --ff-only --quiet origin/main 2>>"$LOG"; then
  log "skip: main can't fast-forward to ${remote:0:7}"
  exit 0
fi
after="$(git rev-parse HEAD)"
log "updated ${before:0:7} -> ${after:0:7}"

if [ "${EDITH_SKIP_INSTALL:-0}" != "1" ]; then
  if [ -f package-lock.json ] && git ls-files --error-unmatch package-lock.json >/dev/null 2>&1; then
    npm ci --no-audit --no-fund >>"$LOG" 2>&1 || { log "npm ci failed"; $ALERT "EDITH update to ${after:0:7} failed: npm ci. Still running the old code." ; exit 1; }
  else
    npm install --no-audit --no-fund >>"$LOG" 2>&1 || { log "npm install failed"; $ALERT "EDITH update to ${after:0:7} failed: npm install. Still running the old code."; exit 1; }
  fi
fi
if ! npm test >>"$LOG" 2>&1; then
  log "tests FAILED on ${after:0:7}; not restarting"
  $ALERT "EDITH update to ${after:0:7} failed its tests, so I didn't restart anything. Check ~/.edith/update.log."
  exit 1
fi
log "tests pass"
$RESTART_BRIDGE >>"$LOG" 2>&1 && log "bridge restarted"
if git diff --name-only "$before" "$after" | grep -q '^skills/'; then
  $RESTART_GATEWAY >>"$LOG" 2>&1 && log "OpenClaw restarted (skills changed)"
fi

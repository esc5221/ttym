#!/bin/sh
# ttym-codex-hook.sh — Codex CLI SessionStart hook (codex_hooks v0.114+)
# Maps a Codex session to the ttym session it runs inside.
#
# Same contract as the Claude and Codex stop hooks: HTTP to the owning server
# via TTYM_PORT, no CLI dependency, always exit 0.
#
# Why a script instead of the inline command this replaces:
#
#   [ -z "$TTYM_SESSION_ID" ] && exit 0; jq -r .session_id \
#     | xargs -I{} ttym meta $TTYM_SESSION_ID --codex-session {}
#
# `ttym meta` prints the session's metadata to stdout, and Codex reads a
# SessionStart hook's stdout as its own JSON. Valid JSON, wrong schema —
# Codex answered "hook returned invalid session start JSON output" on every
# start inside a ttym pane. Nothing here writes to stdout.

[ -z "$TTYM_SESSION_ID" ] && exit 0

# Only the pane's own Codex speaks for the pane. A `codex exec` started by another agent inside the pane (Claude's
# Bash tool, a script under Codex) inherits TTYM_SESSION_ID as well; marking the pane as Codex then makes ttym read
# Claude's composer as Codex's (each web send waited 15 s for a `›` that never came, 12/12). Walk up from this
# hook to the pane's holder: a Claude on the way, or a second Codex, means the Codex here is a guest.
nested_codex() {
  pid=$PPID; codexes=0; hops=0
  while [ -n "$pid" ] && [ "$pid" -gt 1 ] && [ "$hops" -lt 16 ]; do
    name=$(ps -o comm= -p "$pid" 2>/dev/null); name=${name##*/}
    case "$name" in
      ttym-holder*) break ;;
      claude*) return 0 ;;
      codex*) codexes=$((codexes + 1)) ;;
    esac
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' '); hops=$((hops + 1))
  done
  [ "$codexes" -gt 1 ]
}
nested_codex && exit 0

BASE="http://127.0.0.1:${TTYM_PORT:-7690}"

HOOK_PAYLOAD=$(cat)
CODEX_SESSION=$(printf '%s' "$HOOK_PAYLOAD" | jq -r '.session_id // empty' 2>/dev/null)
[ -z "$CODEX_SESSION" ] && exit 0

curl -s -m 5 -X POST "$BASE/api/internal/sessions/$TTYM_SESSION_ID/agent" \
  -H 'content-type: application/json' \
  -d "{\"codexSessionId\":\"$CODEX_SESSION\",\"codexActive\":true}" >/dev/null

exit 0

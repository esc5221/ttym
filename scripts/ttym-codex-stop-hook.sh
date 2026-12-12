#!/bin/sh
# ttym-codex-stop-hook.sh — Codex turn-end hook (codex_hooks v0.114+)
#
# Same contract as the Claude stop hook: HTTP to the owning server via
# TTYM_PORT, no CLI dependency, always exit 0, stderr left visible.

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

if [ -n "$CODEX_SESSION" ]; then
  AGENT_PATCH="{\"codexActive\":false,\"codexSessionId\":null,\"codexLastSessionId\":\"$CODEX_SESSION\"}"
else
  AGENT_PATCH='{"codexActive":false,"codexSessionId":null}'
fi
curl -s -m 5 -X POST "$BASE/api/internal/sessions/$TTYM_SESSION_ID/agent" \
  -H 'content-type: application/json' -d "$AGENT_PATCH" >/dev/null

# Settle the interaction. Codex's Stop input carries the last assistant message,
# the rollout path and the turn id — the server reads the turn by that id.
STOP_BODY=$(printf '%s' "$HOOK_PAYLOAD" | jq -c \
  '{event: "Stop", reply: (.last_assistant_message // null), transcriptPath: (.transcript_path // null), turnId: (.turn_id // null)}' 2>/dev/null)
[ -z "$STOP_BODY" ] && STOP_BODY='{"event":"Stop"}'
curl -s -m 5 -X POST "$BASE/api/internal/sessions/$TTYM_SESSION_ID/stop" \
  -H 'content-type: application/json' -d "$STOP_BODY" >/dev/null

exit 0

#!/bin/sh
# ttym-agent-hook.sh <claude|codex> — every agent hook event, one script.
#
# Sends the event to the server that owns this pane (POST /api/internal/sessions/:id/event) with the agent's pid,
# so the server can tell which process said it (agent-state.ts: an event from another pid is dropped). When the
# server is down the event is appended to a spool file the server reads when it comes back — a Stop lost in a
# restart window used to leave a pane "working" for a quarter of an hour.
#
# Prints nothing except, on Claude's SessionStart, the reader guide the server serves (Claude adds stdout to the
# context). PermissionRequest reads stdout as a decision, so nothing else may be printed. Always exits 0.

[ -z "$TTYM_SESSION_ID" ] && { cat >/dev/null; exit 0; }
AGENT="${1:-claude}"

if [ "$AGENT" = "claude" ]; then
  # A claude started inside another claude (claude -p from a Bash tool) is not this pane's agent.
  _LIB="$(dirname "$0")/ttym-hook-nested.sh"
  if [ -r "$_LIB" ]; then
    . "$_LIB"
    if ttym_nested_claude; then cat >/dev/null; exit 0; fi
  fi
fi

PORT="${TTYM_PORT:-7690}"
BASE="http://127.0.0.1:$PORT"
PAYLOAD=$(cat)

# The agent's pid: Claude runs hooks as its direct children (measured, 2.1.346); a `sh -c` in between is skipped.
AGENT_PID=$PPID
for _i in 1 2 3; do
  _comm=$(ps -o comm= -p "$AGENT_PID" 2>/dev/null)
  case "$(basename "$_comm" 2>/dev/null)" in
    claude|codex|node|claude-*|codex-*) break ;;
  esac
  _up=$(ps -o ppid= -p "$AGENT_PID" 2>/dev/null | tr -d ' ')
  [ -z "$_up" ] || [ "$_up" -le 1 ] && break
  AGENT_PID=$_up
done
# Codex runs hooks from a shared app-server whose pid is not the pane's codex: name no pid and let the server
# attribute by session id instead.
[ "$AGENT" = "codex" ] && AGENT_PID=0

# When the agent did it, to the millisecond, on the same clock Claude stamps its status record with: the server orders
# hooks and records by these times (last one wins), not by when they happened to arrive.
NOW_MS=$(perl -MTime::HiRes=time -e 'printf "%d", time*1000' 2>/dev/null || echo $(($(date +%s) * 1000)))
BODY=$(printf '%s' "$PAYLOAD" | jq -c --arg agent "$AGENT" --argjson pid "$AGENT_PID" --argjson at "$NOW_MS" '{
  agent: $agent, pid: $pid, at: $at, atMs: true,
  event: (.hook_event_name // null),
  sessionId: (.session_id // null),
  turnId: (.prompt_id // .turn_id // null),
  source: (.source // .trigger // null),
  reason: (.reason // .error // null),
  tool: (.tool_name // null),
  agentId: (.agent_id // null),
  notificationType: (.notification_type // null),
  prompt: ((.prompt // "") | .[0:200]),
  inFlight: (if (has("background_tasks") or has("session_crons")) then {tasks: ((.background_tasks // []) | length), crons: ((.session_crons // []) | length),
      detail: { tasks: ((.background_tasks // []) | map({type, status, description: ((.description // .command // "") | .[0:80])}) | .[0:10]),
                crons: ((.session_crons // []) | map({schedule, recurring: (.recurring // false), prompt: ((.prompt // "") | .[0:80])}) | .[0:10]) } } else null end),
  reply: (.last_assistant_message // null),
  transcriptPath: (.transcript_path // null)
}' 2>/dev/null)
[ -z "$BODY" ] && exit 0

CODE=$(curl -s -m 3 -o /dev/null -w '%{http_code}' -X POST "$BASE/api/internal/sessions/$TTYM_SESSION_ID/event" \
  -H 'content-type: application/json' -d "$BODY")
case "$CODE" in
  2*) ;;
  404)
    # A server from before /event: the old scripts' routes still exist there.
    case "$AGENT" in
      claude) _old="$(dirname "$0")/ttym-claude-activity-hook.sh"
              _ev=$(printf '%s' "$BODY" | jq -r .event)
              case "$_ev" in
                SessionStart) printf '%s' "$PAYLOAD" | "$(dirname "$0")/ttym-claude-hook.sh"; exit 0 ;;
                Stop|StopFailure|SessionEnd) printf '%s' "$PAYLOAD" | "$(dirname "$0")/ttym-claude-stop-hook.sh" "$_ev"; exit 0 ;;
                *) printf '%s' "$PAYLOAD" | "$_old" ;;
              esac ;;
    esac ;;
  *)
    # Server down or restarting: keep the event for when it is back.
    SPOOL="/tmp/ttym-$(id -u)"
    mkdir -p "$SPOOL" 2>/dev/null
    printf '{"pane":%s,"body":%s}\n' "$TTYM_SESSION_ID" "$BODY" >> "$SPOOL/hook-spool-$PORT.jsonl" 2>/dev/null ;;
esac

# Claude adds a SessionStart hook's stdout to the session context: the reader guide, when config turns it on.
if [ "$AGENT" = "claude" ] && [ "$(printf '%s' "$BODY" | jq -r .event 2>/dev/null)" = "SessionStart" ] && [ "${CODE#2}" != "$CODE" ]; then
  curl -s -m 3 -f "$BASE/api/internal/reader-markup" 2>/dev/null
fi
exit 0

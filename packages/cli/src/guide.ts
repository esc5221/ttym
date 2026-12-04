/**
 * ttym guide <topic> — 이 바이너리 버전의 사용법을 출력한다.
 *
 * 에이전트에게 주는 지침을 스킬 파일이나 프로젝트 CLAUDE.md에 복사해 두면 CLI가 바뀔 때
 * 어긋난다. 여기 두면 지금 실행되는 바이너리와 같은 버전의 글이 나온다(Orca의 `skills get`과 같은 이유).
 */
import { READER_MARKUP_GUIDE } from '@ttym/protocol';

const AGENTS = `# ttym: talking to other agents

You are in a ttym pane if $TTYM_SESSION_ID is set. Other panes in your workspace
are addressed as :name (same workspace), ws:name, or %id.

  ttym current --json                    who and where you are
  ttym workspace info --current --json   the members you can talk to, and their state

## Ask and wait (synchronous)

  ttym await :bob -- "question or task"

Sends the text as if typed into bob's input, then blocks until bob's turn ends
(Claude Code: Stop hook; also works while bob is asleep: it wakes bob first).
It returns what bob actually said: the last text message of that turn, read
from bob's transcript. Bob does not need to "reply" to you; bob answers normally.
Your address is prepended as "[ttym · from ws:you]" so bob knows it is you.

Under the answer you get two lines:

  ── turn int_xxx · 42s · tools 3 (Bash 2, Read 1) · edited 1: foo.ts
     more: ttym turn int_xxx   (--full: tool inputs/outputs)

The answer is bob's summary. Read the footer before trusting it: "no tools" means
bob only talked; edits without a test run may deserve a look. To see more:

  ttym turn int_xxx          every text bob wrote + one line per tool call
  ttym turn int_xxx --full   tool inputs and outputs (long outputs clipped)
  ttym turn int_xxx --path   the transcript JSONL, for grep

"edited" counts Edit/Write tool calls only; files written from Bash (cat > f,
sed -i, formatters) do not show up there, but they do in ttym turn.

Default timeout is 120000 ms (--timeout <ms>). A timeout does not cancel bob's
turn: await exits with code 124 and prints nothing on stdout. Keep waiting on
the same request with:

  ttym await --id int_xxx [--timeout <ms>]

## Hand off and keep working (background)

For anything longer than a quick question, run the await in the background with a
generous timeout, and do other work until it finishes:

  Claude Code: Bash tool with run_in_background: true
    ttym await :bob --timeout 1800000 -- "run the full test suite and fix failures"

You are notified when the command exits, with bob's answer as its output. While a
background task runs, ttym will not put you to sleep. Several awaits to different
members can run in parallel; each finishes on its own.

  No background notifications (Codex, scripts): hand off and take a ticket.
    ttym await :bob --timeout 1000 -- "the task"     exits 124 at once; stderr
                                                      names the id; bob keeps working
    ... do other work ...
    ttym await --id int_xxx --timeout 1800000         collect the answer when you
                                                      are ready (returns at once if
                                                      bob already finished)

## Choosing how much to read

  quick fact / yes-no             the answer alone
  bob changed files or ran tests  answer + footer; ttym turn if the footer surprises you
  you must verify bob's work      ttym turn --full, or read the files yourself

## Pitfalls

- One request per member at a time: a second await to the same member abandons
  the first.
- await is for agents (Claude Code, Codex) and shells with shell integration: to
  such a shell it runs the text as a command and returns that command's output.
  A terminal with no turn-end signal (a bare REPL, vim, a shell without
  integration) only times out; drive it with ttym send and read ttym screen.
- ttym send writes raw bytes and does not wait. To type a line and press
  Enter (no answer awaited): ttym send <addr> --submit -- "text" — it waits
  for the agent's composer and checks the text left it. Single keys stay raw:
  Enter in a TUI is "\\r", in a shell "\\n".
- --no-from drops the sender line; --bare drops the footer; --json gives
  { output, screen, reason, interaction: { id, status, summary, interrupted, more } }.
  output is the answer only; screen is the live screen when there was none.
  reason "failed" with interaction.interrupted set means the turn was cut off;
  its reason is "error" (API error, connection lost — message says which) or
  "interrupted" (Esc or a denied prompt). Hand the work over again.

## A second agent with the same context

  ttym agent fork <ws:name | %id | conversation-id> [--to <ws>] [--after <ws>] [--name <member>] [--title <name>]

A copy of that conversation under a new id, in a new pane of its folder, started with the flags the original runs
with. The original is not touched and keeps running. Use it to try another direction from the same point, or to
hand a side task to an agent that already knows the context. --to a workspace that does not exist creates it in
the source's stream, right after the source. A Claude fork is named <title>-fork, which also writes its
transcript (a fork without a message cannot be woken after a sleep).
`;

const CANVAS = `# ttym canvas: a page you write, with the conversation inside it

  ttym canvas <dir>      this pane shows <dir>/index.html as its page (dir and a first page are made if missing;
                         the first page is a board to rewrite: state · things to decide with buttons · note · log)
  ttym canvas --off      back to the terminal; the files stay

Everything else is files. Write HTML into <dir>; the pane redraws a file as soon as it
changes (only that file — scroll and what the person picked stay).

## The page: <dir>/index.html

Design it however suits the work: a plan beside the chat, the chat under a table,
a full-width board with a narrow chat column. Put the conversation where it belongs:

  <ttym-chat></ttym-chat>          the conversation and the input box draw in this box.
                                   Size and place it with CSS like any block (it needs a
                                   height: give it one, or put it in a grid/flex row).

Without a <ttym-chat> the conversation goes in a column on the right.

It takes the page's colours and font at that spot. To set them yourself:

  <ttym-chat theme="light" font-size="13" accent="#2f5fd0"></ttym-chat>

The person can move it (page place / right / bottom / floating), drag its edge, fold it to
its input, or hide it; that is kept per canvas in their browser. Size the chat's column from
the variables the runtime sets, so the page lays itself out again when they do:

  grid-template-columns: minmax(0, 1fr) var(--ttym-chat-w, minmax(380px, 40%));
  (stacked: grid-template-rows: minmax(0, 1fr) var(--ttym-chat-h, minmax(320px, 58%)))

--ttym-chat-w / -h is the width or height they dragged it to, and 0px while the chat is
somewhere else (moved, folded, hidden — <ttym-chat> is hidden then). The starting page does this.

## Cards in the conversation

Any other .html in <dir> can appear at a point of the conversation: name it in your
reply as a link or a path, and the reader draws the file there as a card.

  비교는 [compare.html](compare.html)에 있습니다.        or   \`plan/step2.html\`

Write the file before you send the reply. Rewrite it later and the card updates in
place (an earlier card too). Keep cards small; the page is for the big picture. The person
can fold a card or open it over the whole canvas.

## Back to you

What the person picks reaches your input box as a draft; they read it and send it.

  <button data-ttym-send="2단계는 B안으로">B안</button>    puts that text (no value: the button's text) and marks the
                                                         button picked (✓, [data-ttym-picked] to style it). One pick per
                                                         group (the buttons' parent, or data-ttym-group="name"): picking
                                                         another swaps the text in the draft; pressing it again undoes.
                                                         Picks survive reloads and your rewrites of the page, and are in
                                                         <dir>/.ttym-state/<file>#picks.json for you to read.
  <form data-ttym-form="설정"> <input name="port"> <button>보내기</button> </form>
                                                         puts "[설정]\nport: 7690"
  selecting text in a page offers "입력칸에 인용"           puts [file#id] "the text" — give sections
                                                         an id so you know where it came from
  <button data-ttym-submit="배포해">배포</button>          sends it at once (no draft) — for unambiguous
                                                         actions only; marked like a pick
  window.ttym.send(text) / window.ttym.submit(text)        the same from your own script

review-html pages (data-review + review.js) work as they are: their 'bp 입력창에 넣기' button
puts the result into this input.

## Keeping state

  window.ttym.save(obj)       kept in <dir>/.ttym-state/<file>.json — read it yourself to see what
                              the person picked without being told
  window.ttym.state           what was saved last time (also after a reload);
                              addEventListener('ttym:ready', e => e.detail.state)

Pages run sandboxed: no cookies, no fetch to ttym. Relative links to files in <dir> work.
`;

const TOPICS: Record<string, string> = { agents: AGENTS, markup: READER_MARKUP_GUIDE, canvas: CANVAS };

export function cmdGuide() {
  const topic = process.argv[3];
  const text = topic ? TOPICS[topic] : undefined;
  if (!text) {
    console.log(`usage: ttym guide <topic>\ntopics: ${Object.keys(TOPICS).join(', ')}`);
    process.exit(topic ? 2 : 0);
  }
  process.stdout.write(text);
}

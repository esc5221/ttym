# ttym

웹 기반 터미널 멀티플렉서. 서버가 PTY 세션을 관리하고, workspace 단위로 여러 멤버(터미널/에이전트)를 묶어 협업·자동화한다.

## 구조

```
packages/cli/      CLI (@ttym/cli → esbuild 번들 dist/ttym. bin/ttym은 얇은 런처)
packages/server/   서버 (@ttym/server → dist/ttym-server.js)
packages/web/      브라우저 앱 (@ttym/web — 구 demo)
packages/desktop/  Tauri 앱 (@ttym/desktop — 구 native)
packages/ui/       React 터미널 컴포넌트 (@ttym/ui — 구 client). vt의 TerminalMux를 재export
packages/vt/       DOM·React 없는 클라이언트 코어 (@ttym/vt) — TerminalMux(WS·attach·
                   seq ACK·snapshot/delta replay·push 이벤트) · ansi · local-echo · panels
packages/protocol/ wire 포맷 (@ttym/protocol) — 서버·클라 공용 단일 구현
packages/api/      HTTP 클라이언트 (@ttym/api)
packages/shared/   도메인 규칙 — layout 트리 연산 (@ttym/shared)
holder/            Rust PTY holder (세션당 1개, detached, 서버 생존과 무관)
scripts/           빌드·hook·fixture 캡처 스크립트
docs/              architecture.md · adr-0001-membership.md · embedding.md · remote-access.md
                   (docs/local/은 비추적 산출물)
```

CLI 문법(콜론 주소가 유일한 문법): `ttym new <name>` · `ttym split <ws:name> <name>` ·
`ttym send|await|screen <ws:name|:name|%id>`. 자세한 것은 docs/architecture.md.
다른 머신의 세션은 `box%78` · `box/ws:name` · `ttym --host box <명령>` — 이름은 `~/.ttym/hosts.json`,
그 머신의 ttym이 ssh로 실행한다(packages/cli/src/hosts.ts).

서버 기본 포트: 7690. PID/로그: `~/.ttym/`

## Workspace/Member CLI

### 컨텍스트 확인
```sh
ttym current --json                        # 내가 속한 project/workspace/member
ttym workspace info --current --json       # workspace 전체 멤버 + 상태
```

### Member 관리
```sh
# 추가 (zsh)
ttym workspace add --current --name runner --role executor --cmd /bin/zsh

# 추가 (Claude Code)
ttym workspace add --current --name claude-sub --role agent --cmd claude --dangerously-skip-permissions

# 제거 (세션 종료)
ttym workspace remove --current <member>

# 분리 (세션 유지, 멤버십만 해제)
ttym workspace detach --current <member>
```

### 명령 전송
```sh
# zsh에는 \n
ttym send :runner -- $'echo hello\n'

# Claude/Codex TUI에 글을 넣고 보내기까지: --submit (답은 안 기다린다 — 기다리려면 await)
ttym send :claude-sub --submit -- '프롬프트 내용'
ttym send :runner --submit -- 'echo hello'      # 셸이면 LF. --submit=cr|lf 로 정할 수도

# 키 하나만은 그대로
ttym send :claude-sub -- $'\r'
```

`--submit`과 await는 같은 길(server/src/submit.ts)로 넣는다: 에이전트가 booting이면 기다림(상태 기계), waiting이면 거절 →
512바이트 조각 → CR → 그 글을 담은 UserPromptSubmit이 오면 확인, 1.5초 안에 안 오고 입력칸에 글이 남아 있으면 붙여넣기 끝 `\e[201~` + CR 한 번 더.
그래도 남으면 send는 종료 1(`submitted: false`), await는 바로 `failed` + `interrupted.reason: 'stuck'`.
`send -- $'글\r'`은 긴 글이면 붙여넣기로 읽혀 CR이 줄바꿈이 된다(`[Pasted text #1 +31 lines]`로 남음).

핵심: 인터랙티브 TUI(raw mode)는 Enter = CR(0x0d). 일반 쉘은 LF(0x0a).

send API(`POST /api/sessions/:id/send`)는 `Buffer.from(data)` — 이스케이프 해석 없이 문자열을 그대로 바이트로 전달. 따라서:
- CLI에서: `$'\r'` 또는 `$'\x0d'`로 실제 CR 바이트를 보내야 함
- Claude Code Bash tool 환경에서는 `$'...'` ANSI-C quoting이 안 될 수 있음. 이 경우 `printf '\r'` 파이프 등 우회 필요
- await 명령은 `\r` 자동 append 내장 (payload에 CR/LF 없으면 `\r` 추가)

### await — 묻고 답을 받는다

`ttym guide agents`가 이 바이너리 기준의 사용법(동기·백그라운드·이어받기·얼마나 읽을지)을 출력한다.
에이전트에게는 이걸 읽으라고 하면 된다. 아래는 구조.

```sh
ttym await :bob -- '질문'                  # 답 + 요약 한 줄(turn id · 시간 · 도구 · 수정 파일)
ttym turn <interaction>  [--full|--path]   # 그 턴에 한 말 전부 + 도구 한 줄씩 / 입력·출력까지
ttym await --id <interaction>              # timeout(종료 코드 124) 난 요청을 이어서 기다림
ttym await :bob --json -- '질문'           # { output, screen, reason, interaction: { id, summary, more } }
```

상대에 따라 완료 신호와 답이 다르다:

```
상대                        완료 신호          답
셸 (셸 통합 OSC 133)         133;D              그 명령의 출력 구간 (common.ts shellAwait)
Claude Code · Codex         Stop 훅            그 턴의 마지막 말 — 훅 입력의 last_assistant_message.
                                              turn·요약은 transcript_path의 JSONL에서 (agent-turn.ts)
                                              둘 다 없으면 보낸 뒤의 화면 구간 (transcriptSource: screen)
신호 없는 터미널             없음               timeout. --json의 screen에 그 순간 화면. send + screen으로 다룬다
```

- 병렬 가능: 여러 멤버에 동시에 await하면 각각 따로 끝난다. 한 멤버에 두 번째 await는 첫 번째를 버린다.
- pane 안에서 에이전트에게 보내면 앞에 `[ttym · from ws:name]`이 붙는다 (`--no-from`).
- 자는 에이전트에게 보내면 깨운 뒤 보낸다.

### 프로비저닝 속도

- **Codex**: add 응답 오면 즉시 ready. 부팅 대기 불필요.
- **Claude Code**: add 후 3~5초 부팅 필요 (welcome 화면 렌더링).
- **zsh**: 즉시 ready.

### 에이전트별 submit 차이

- **Claude Code**·**Codex**: `\r` (CR) — await가 자동 처리
- **zsh**: `\n` (LF)

Codex 훅은 `codex_hooks` feature flag(v0.114.0+)와 `~/.codex/hooks.json`의 SessionStart·Stop 등록이 필요하다
(`scripts/ttym-codex-hook.sh`, `scripts/ttym-codex-stop-hook.sh`). hooks.json이 바뀌면 Codex가 다음 실행 때 신뢰를 묻는다.

## reader 웹 입력칸 (WebComposer)

reader 모드 아래쪽 입력. 칸 메뉴 `input area: native ↔ web`(폰·Zen도 같은 선택). Claude Code 칸에서만 web이고,
Claude가 평범한 입력칸(❯)을 그릴 때만 웹 textarea가 그 자리를 덮는다. 허락 창·질문 창·선택 메뉴·외부 편집기 중에는
터미널 줄 그대로(native)이고 키보드도 터미널로 간다. web/src/reader/WebComposer.tsx · composer-keys.ts.

- 초안 소유: 웹이 비어 있으면 Claude 입력칸을 화면에서 읽어 보여 준다(미러). 고치는 순간 가져오고 Claude 쪽은
  Ctrl+K·Ctrl+U로 비운다(Esc Esc는 history.jsonl에 남겨서 안 씀). 여러 줄로 그려진 글은 원문(대화의 프롬프트·대기열·
  보낸 글)과 공백 무시로 맞춰 되찾고, 못 찾거나 `[Pasted text #]` 칩이 있으면 가져오지 않고 키를 그대로 보낸다.
- 빈 입력칸의 ↑ ↓ Tab → Space는 Claude로 → 입력 기록·대기열 고치기·제안 수락·음성(Space 길게)을 Claude가 한다.
- 웹이 안 쓰는 키(Ctrl/Alt 조합, Shift+Tab)는 초안을 Enter 없이 넘긴 뒤(`send` API `submit: 'none'`) 바이트로 보낸다.
  키 표를 웹에 두지 않는다 — 사용자 keybindings.json은 Claude가 적용한다.
- 보내기는 `submit: 'cr'`(submit.ts). 누르는 즉시 비우고 순서대로 보낸다. 그 전에 Claude 입력칸에 끼어든 글이 있으면 비우고 알린다.
- `/`(맨 앞 또는 공백 뒤)·`@` 자동완성: `GET /api/sessions/:id/composer`(server/src/composer.ts) — 칸 Claude의 cwd에서
  `claude -p` stream-json `initialize`(명령·인자 힌트·에이전트) + 숨은 holder(220×100)에 띄운 Claude의 `/` 메뉴를 끝까지 읽은 것
  (터미널 전용 /resume·/plan…, API에 없음). 폴더당 첫 조회 ~10s, 한 번에 한 폴더, mtime 키 + 1시간 캐시. `@`는 `/composer/files`(rg --files).
- 이미지 붙여넣기는 `/api/upload` → 경로. 폰 키바는 이 칸 입력칸에 포커스가 있으면 그 입력칸으로 간다.
- 초안·전송 대기는 컴포넌트 밖 칸별 저장소(reader/composerStore.ts, sessionStorage) — Claude가 다시 그릴 때 입력칸이
  다시 만들어져도 남는다. 입력칸을 못 찾은 상태 0.5s까지·깨진 화면(입력칸에 가로줄 조각)인 동안은 직전 입력칸을 유지.
- 높이는 접힌 줄까지(scrollHeight), 안쪽 스크롤 없음. 화면 45%를 넘으면 페이지 안으로. Shift/Option+Enter = 줄바꿈.
- ⌘/Ctrl+←→↑↓(칸 이동·명령 점프, WorkspacePage)는 ⇧·⌥가 붙거나 글이 든 입력칸이면 양보한다.

## 뷰어 (`ttym open`)

pane 안에서 파일·URL을 연다. macOS `open` 대체 — 크롬 새 탭이 아니라 그 pane의 헤더 탭으로 붙는다.

```sh
ttym open report.html                    # 이 pane. 경로는 CLI cwd 기준
ttym open a.md b.csv --full              # 여러 개 = 탭 여러 개. --full은 workspace 전체 덮기
ttym open out.html --to :reviewer        # 다른 pane
ttym open dist/                          # 디렉터리. index.html 있으면 사이트로
ttym open --root dist dist/app/x.html    # 파일 탭의 권한을 dist/** 로 넓힘
ttym open http://localhost:9003          # URL은 iframe 그대로
ttym view list  [--to <addr>]
ttym view close (<target> | --id <vid> | --all)
```

- 같은 target을 다시 열면 새 탭이 아니라 그 탭 재로드(rev+1). 에이전트가 "다시 만들었다"를 같은 명령으로 말한다.
- renderer는 서버가 확장자로 정한다: html·pdf·url → iframe(sandbox), md → markdown, csv·tsv·jsonl → 표,
  json, 코드, 이미지, 디렉터리 목록.
- 파일 탭이 서빙하는 범위는 **그 파일 + 부모 폴더의 정적 자산(png/css/js/폰트…)뿐**. `.json`·`.env`·`.txt`는 403.
  넓히려면 디렉터리를 열거나 `--root`. 근거·구조는 docs/local/260904_viewer-plan.md.
- 상태: `~/.ttym/<runtime>/viewer.json` (server/src/viewer/). meta annotation이 아니다 — PATCH로 우회 못 하게.
  push는 CMD.VIEW(0x11), 전체 스냅샷. active 탭·pane/full·스크롤은 클라이언트(localStorage).
- 콘텐츠는 `/view/<cap>/…` (cap = 128bit 토큰, GET/HEAD, 읽기 전용 CORS). 제어는 `/api/sessions/:id/views`.

## canvas (`ttym canvas`)

에이전트가 쓰는 HTML 폴더를 칸의 화면으로 띄우고, 그 안에 대화창을 넣는다. 배치는 명령이 아니라 파일에 적는다.
쓰는 법은 `ttym guide canvas`(에이전트에게 이걸 읽으라고 하면 된다).

```sh
ttym canvas ./canvas      # 이 칸의 화면 = canvas/index.html (폴더·첫 페이지가 없으면 만든다). 같은 폴더 다시 = 재로드
ttym canvas --off         # 터미널로. 파일은 남는다
```

- 서버: 뷰어 탭 하나(렌더러 `canvas`, 디렉터리 tree scope, 세션당 하나) + 폴더 감시(server/src/viewer/canvas.ts).
  바뀐 파일은 탭의 `changed {seq, files}`로 push — 웹은 그 파일의 iframe만 다시 그린다(index·자산이면 페이지, 카드 파일이면 그 카드).
- canvas의 .html은 서빙할 때 `<head>` 바로 뒤에 런타임을 끼운다(`withRuntime`). 페이지는 sandbox iframe 그대로(same-origin 없음),
  웹 앱과는 postMessage만: `ttym:slots`(<ttym-chat> 위치) · `ttym:size`(카드 높이 = 내용 아래 끝) · `ttym:draft` · `ttym:save` · `ttym:scroll`.
- 대화창: `<ttym-chat>` 자리에 웹 앱이 겹쳐 그린다(web/src/viewer/canvas/CanvasView.tsx — reader 블록 + WebComposer, 페이지 스크롤을 따라감).
  없으면 오른쪽 칸. 색·글꼴은 그 자리의 페이지 것을 따른다(런타임 `lookOf`, `theme`·`font-size`·`accent` 속성이 우선).
  사람은 머리줄에서 위치(자리·오른쪽·아래·창)·접기(입력칸만)·숨기기, 경계선 끌기(두 번 누르면 원래 크기). canvas마다 localStorage.
  페이지는 그에 맞춰 다시 배치된다: 웹이 `ttym:chat {placed, w, h}`를 보내고 런타임이 <ttym-chat> 크기와 `--ttym-chat-w/-h`를
  바꾼다(다른 곳으로 옮기면 0px + <ttym-chat> 숨김). 페이지가 칸 크기를 이 변수로 잡아야 한다(시작 템플릿은 그렇게 돼 있다).
  대화 속 canvas .html 링크·경로는 그 블록 뒤에 카드로 펼친다(index.html 제외). 카드는 접기 ▾ · 크게 ⤢(Esc) · ↗.
- 첫 페이지(`STARTER_INDEX`)는 보드 템플릿: 지금 상태 · 정할 것(버튼) · 의견 폼 · 기록 + 대화창. 에이전트가 고쳐 쓴다.
- 페이지 → 입력칸 초안(보내지 않음): `data-ttym-send` · `form[data-ttym-form]` · 글 선택 후 "입력칸에 인용"(`[file#id] "…"`) · `window.ttym.send`.
  바로 보내기는 `data-ttym-submit` · `window.ttym.submit`. 누른 버튼은 ✓(`data-ttym-picked`), 묶음당 하나, `<file>#picks.json`에 저장.
  review-html의 `bp:compose`도 같은 길이다(일반 뷰어 탭 포함, canvas/bridge.ts). 웹 입력칸이 떠 있으면 composerStore `insert`로,
  없으면 Claude 입력칸에 직접 친다(`submit: 'none'`).
- `window.ttym.save(obj)` → `<dir>/.ttym-state/<file>.json`(`/api/sessions/:id/canvas/state`). 에이전트가 직접 읽어 고른 것을 본다.

## 임베드 (`ttym embed`)

다른 웹앱에 ttym 패널을 넣는다. 소비처는 키로 grant를 받고, 패널은 그 grant가 닿는 워크스페이스·세션만 본다.
사용법·API·SDK는 docs/embedding.md, 구조는 docs/architecture.md "임베드".

```sh
ttym embed consumer add <id> --origin <url> --workspace <ws> --profile default='zsh -l' [--keep-one]
ttym embed consumer list | rotate <id> | remove <id>
```

- 서버: packages/server/src/embed/ (store·authorize·http). 패널·SDK: packages/web/embed/ → web/dist/embed/v1.
- grant 발급·폐기는 admin 리스너에서만: 기본 `~/.ttym/embed.sock`, `TTYM_EMBED_ADMIN=host:port|경로|off`.
- grant 연결은 /embed/v1/ws만 쓴다. 기존 /ws·웹앱은 필터를 거치지 않는다. push는 전부 server.ts `sendPush` 하나로.
- 새 CMD를 추가하면 embed/authorize.ts INBOUND에 행을 넣어야 grant 연결에서 쓸 수 있다(없으면 embed.test.ts가 실패).
- 소비처는 전용 인스턴스에 붙인다 — 탭 셸이 루프백 무인증 API로 같은 인스턴스 전체에 닿기 때문.

## 에이전트 절전 (agent sleep)

안 쓰는 pane의 Claude Code를 내리고(200~600MB/개), 입력이 오면 그 화면 그대로 되살린다. server/src/agent-sleep.ts.

```sh
ttym agent sleep <addr>        # 지금 재우기. Ctrl-C ×3 (transcript에 안 남음). 셸·PTY·세션은 그대로
ttym agent wake <addr>         # 지금 깨우기 (입력·send·await가 오면 자동으로 깨어난다)
ttym agent status              # 자는 pane 목록 + 돌려받은 RAM
ttym agent dismiss <addr>      # resume 실패 표시(하단 알약)만 지우기. 웹 알약의 ✕ · restore도 같은 일
ttym agent restart --stale     # claude·codex 업데이트 후: 옛 버전으로 도는 것을 같은 대화로 다시 띄움
ttym agent relaunch <addr> --model <m> [--route relay|direct]   # 같은 대화를 다른 모델로 다시 띄움
```

- `agent restart`(<addr>... | --stale, --dry-run): sleep + wake를 한 pane씩. 깨어 있는 pane만 대상이고, 자는 pane은
  다음 wake가 어차피 새 바이너리다. 옛 버전 판정은 CLI가 한다 — Claude는 `~/.claude/sessions/<pid>.json`의
  `version`, 그 외는 실행 파일 경로(lsof)를 `which claude|codex`의 실제 경로·`--version`과 비교.
  건너뛰는 것: sleep이 거절하는 것 전부, 입력창에 안 보낸 글자(Ctrl-C가 지운다. `composerText`), 30초 안의 입력,
  transcript가 아직 없는 대화(메시지 0개 — 내리면 resume할 게 없다), 명령을 친 pane 자신.
  내렸는데 못 올라오면 거기서 멈춘다. 모델은 안 바꾼다 — resume은 그 대화의 모델을 유지한다.
- `agent relaunch`: restart와 같은 판정(입력칸 빔·30초 조용·턴 없음) 뒤 sleep → 깨울 때 실행 줄만 고쳐서(`editLaunchArgs`:
  `--model` 교체, `--settings <경로 파일>` 넣기/빼기) resume. 고친 줄이 그 칸의 실행 줄이 되므로 다음 재우기·깨우기도 그대로다
  (그 자리 `/model`은 재시작 때 첫 모델로 돌아간다 — 실측 2.1.339). 새 줄이 안 뜨고 셸에 에이전트가 없으면 옛 줄로 되돌린다(`rolledBack`).
  CLI가 모르는 모델 이름은 내리기 전에 거절한다(Claude는 아무 이름이나 받고 첫 요청에서야 실패). GPT는 `~/.claude/routes/relay.json`
  (gpt-route 중계, `~/claude-work/gpt-route`)을 같이 붙인다. API `POST /api/sessions/:id/relaunch {model, addSettings, removeSettings}`.
- 자동: **기본 켜짐, 1시간**. 설정(agents 탭)에서 on/off와 10m·30m·1h·2h. config 키 `agent-sleep-after` —
  키가 없으면 기본값(1h), `off`/`never`/`0`이면 끔. 입력·출력이 그 시간 동안 없고 아래 "바쁨" 신호가 없을 때만.
  한 번에 3개, 3초 간격. pin 같은 수동 예외는 없다 — 에이전트가 스스로 말하는 것으로 판단한다.
- "바쁨" 판정: 상태 기계의 `busyReason`(idle이 아님·턴 열림·백그라운드 셸·in-flight 작업/예약)이 먼저다. 아래는 상태 기계 없이 돌 때의 옛 판정(권위 순, `whyBusy`):
  1. `~/.claude/sessions/<pid>.json`의 status — `waiting`(permission·대화상자, `waitingFor`에 이름)·`busy`
  2. `claudeTurnOpen` — 프롬프트로 열린 턴이 Stop 전
  3. `claudeInFlight` — Stop 훅 페이로드(2.1.269+)의 `background_tasks`·`session_crons`를 stop-hook이 그대로 전달.
     백그라운드 bash/agent/monitor, CronCreate·ScheduleWakeup·/loop 예약이 여기 있으면 안 재운다. 다음 Stop이 갱신.
  4. 프로세스 트리(구버전 폴백) — 에이전트 아래 `shell-snapshots` 셸·`caffeinate`
  durable cron(`.claude/scheduled_tasks.json`)은 resume 후 다시 로드되므로 막지 않는다.
- 자는 동안 뷰어는 마지막 화면에 **frozen** — ATTACH/SNAPSHOT/`ttym screen`이 그 화면을 준다. 셸 프롬프트는 안 보인다.
  화면은 `run/sleep-<id>.ansi`에 저장돼 서버 재시작 후에도 그대로.
- 깨우기: 준비 = 상태 기계가 새 pid의 idle을 볼 때(옛 판정은 아래 화면 확인). 입력은 큐(64KB)에 담고 `ttym agent resume claude <원래 플래그>`를 셸에 친다. 준비 = SessionStart 훅 +
  Claude는 화면 아래 입력칸(가로줄 사이 ❯) + 0.3s 정지(`claudePromptUp`), 그 밖은 출력 500ms 정지. 8초 넘게 안 되면
  화면 아래 줄을 로그에 남기고 넘긴다. 그때 스냅샷 한 장으로 갱신하고 큐를 순서대로 쓴다. `ttym await`는 그대로 동작.
  재우는 중(옛 프로세스 종료 전)에 온 키는 옛 프로세스가 끝난 뒤에 resume한다(바로 SIGTERM).
- 상태는 meta.agentSleep(runtime key, PATCH 불가). CMD.AGENT push에 `sleep`·`pin`. 웹: 헤더 ☾/◌/✕, 하단 알약.
- Codex도 같은 방식(실측 RSS 280~320MB). 차이: 프롬프트 훅이 없어 "턴 열림"은 최근 10초 출력으로 판단하고,
  SessionStart가 첫 턴에야 와서 깨우기는 프로세스 감지(1.5s + 출력 2s 정지)로 끝난다(실측 4초). resume에
  `-c check_for_update_on_startup=false`를 붙인다 — 업데이트 대화상자가 큐의 첫 키를 먹는다.
- `--cmd claude`로 셸 없이 띄운 pane은 아직(PTY가 끝난다).

## 작업 지도 (map)

메인 화면의 두 번째 모드(settings → main view → map). 세션별 AI 요약 + workspace 줄기 배치.

```sh
ttym map refresh                # stale 세션만 배치 요약 (claude -p haiku 기본)
ttym map refresh --force        # 전체 재요약
ttym map refresh --dry-run      # 프롬프트만 출력
```

- 백엔드 규칙 하나: config에 `map-base-url` 있으면 OpenAI 호환 HTTP, 없으면 `claude -p`.
  모델은 `map-model`. API 키는 `~/.ttym/map-api-key`(0600) 또는 `OPENAI_API_KEY` — config 금지(서빙됨).
- 데이터: 세션 요약은 meta.mapSummary(annotations), 배치는 workspace.map, 읽기는 `GET /api/map`.
- 신선도는 seq 기반 — 요약 후 출력이 흐르면 stale. 주기는 서버 내장: config `map-interval = 10m`(기본 off).

## 세션 찾기 (search)

질의 한 줄로 "그 세션이 어느 거였더라"를 찾는다. 웹 ⌘K(Mac) · Ctrl+Shift+K(그 외, Ctrl+K는 readline이라 안 씀), CLI `ttym search`.

```sh
ttym search 마인크래프트 서버 고치던 거      # AI(키가 있을 때) → 없거나 실패하면 글자 일치
ttym search 서버 복구 --lex                  # 이 머신 안에서만. 밖으로 아무것도 안 나간다
ttym search ... --json                       # { query, hits: [{id, workspace, member, title, note, p, via}], ai }
```

- 서버: packages/server/src/search/ (decisions·corpus·service). `GET /api/search?q=&mode=lex|ai`,
  키는 `GET|POST /api/search/api-key`(write-only). 웹: SearchPalette.tsx, 설정의 search 섹션.
- 방식: decisions 모델(Jev)에 세션마다 `noul` 질문("이 세션이 찾는 것인가?")을 한 요청으로 보내고 확률로 정렬한다.
  문서 = workspace 이름 / 요약 제목 / 요약 노트 || 사용자가 보낸 프롬프트 앞 2개(120자). 확률 0.5 미만은 버린다.
  실측(세션 135개, 내가 만든 질의 45개): 단어가 안 겹치는 질의 top1 18/18, 제목에 없는 내용 질의는 프롬프트를 붙여야 13/13
  (붙이지 않으면 1/13). 질의당 약 0.5초·$0.0003~0.0007. 요약이 없는 새 세션은 프롬프트로만 찾힌다.
- 설정(config, map처럼 키는 config에 넣지 않는다): `search-url`(decisions 엔드포인트 전체 주소, 기본
  `https://openrouter.ai/api/alpha/decisions` — 공식 주소로 바꿔 쓸 수 있다, OpenRouter와 같은 요청·응답 모양을 가정),
  `search-model`(기본 `typesafe/jev-1.14`), `search-timeout`(ms, 8000), `search-prompts = off`(프롬프트는 모델에 안 보냄),
  `search-exclude-streams = a, b`(그 줄기는 모델에 안 보냄). 키: `~/.ttym/search-api-key`(0600) > `TTYM_SEARCH_API_KEY` > `OPENROUTER_API_KEY`.
- **키를 넣는 것이 외부 전송의 동의다.** 세션 제목·요약·workspace 이름·(켜 두면) 프롬프트 앞부분이 그 주소로 나간다.
  키가 없으면 글자 일치(`lex`)만 돌고 아무것도 나가지 않는다.
- 엔드포인트가 alpha다. 실패하면(시간 초과·4xx/5xx) 글자 일치로 내려앉고 이유를 UI 아래 줄·CLI stderr에 적는다.

## 에이전트 상태 (agent-state.ts · agent-tracker.ts) — 2026-12-12~

창마다 순수 상태 기계 하나가 "이 창에서 무엇이 돌고 지금 무엇을 하나"를 정한다. 다른 곳은 이 답만 읽는다.
설계·근거·불변식: docs/local/261212_agent-state.html, 명세 docs/spec/AgentPane.tla.

- **인스턴스 = 지금 도는 프로세스(pid).** 종류(claude·codex·agy)는 프로세스로만 정한다. pid가 바뀌거나 사라지면
  그 인스턴스의 턴·대기·session id도 같이 버린다. 옛 meta 키(`*LastStartedAt`·`*Active`)는 종류를 정하지 않는다.
- **수준 신호가 정답, 훅은 빨리 알기.** 1초마다(그리고 `~/.claude/sessions/<pid>.json`이 바뀌면 40ms 안에)
  프로세스표·Claude 상태 기록·화면 조용함을 읽어 맞춘다. 훅이 빠지거나 늦거나 두 번 와도 다음 맞추기가 바로잡는다.
  상태 기록보다 오래된 훅은 단계를 못 바꾼다(턴 결과만 받는다). 시간 제한 땜질(15분 TTL 등)은 없다.
- **훅**: `scripts/ttym-agent-hook.sh claude|codex` 하나가 모든 사건을 `POST /api/internal/sessions/:id/event`로
  보낸다 — 에이전트 pid(훅의 부모, 실측 2.1.346)와 prompt_id(턴 번호)를 붙여서. 서버가 꺼져 있으면
  `/tmp/ttym-<uid>/hook-spool-<port>.jsonl`에 쌓고 서버가 5초마다·켜질 때 읽는다. 다른 pid의 사건은 버린다.
  Codex 훅은 공유 app-server에서 돌아 pid를 안 보낸다(session id로 맞춘다). `ttym agent install`이 옛 스크립트 다섯 개를 바꾼다.
- **단계**: booting → idle ⇄ running ⇄ waiting, compacting, unknown(신호 없음 30초). Claude booting→idle은 상태 기록 idle,
  Codex는 1.5초 조용함. Esc = Interrupt 훅, API 오류 = StopFailure, /compact = PreCompact…PostCompact.
  Stop 없이 상태 기록이 idle이 되면 2초 뒤 턴을 `lost`로 닫는다. 턴 결과(done·interrupted·error·ended·lost)는 단계가 아니라 lastTurn.
- **보내기**(`send --submit`·await·웹 입력칸): booting이면 기다리고, waiting(권한·질문)이면 409로 거절(CLI 종료 1 "not sent"),
  보낸 글은 그 글을 담은 UserPromptSubmit으로 확인한다(화면은 훅 없는 에이전트용 대비). 자는 창은 깨워서 넣는다.
- **await**는 자기가 연 턴의 끝으로만 끝난다 — 턴 도중 보낸 await가 앞 턴의 답을 받던 문제(3e8cda5).
- **읽는 곳**: `GET /api/agents`(AgentView 전체) · `/api/agent-states`·CMD.AGENT push(옛 필드 + `agent`·`lastTurn`) ·
  `/api/sessions/:id/runtime`(`agent.phase`) · `ttym workspace info --json`(멤버마다 `agent`·`sleep`·`lastTurn`) · 웹은 `agentStatus()` 하나.
- meta의 `claudeTurnOpen`·`claudeWaiting`·`claudeActive`·`claudeInterrupted`·`codexActive`는 상태 기계가 쓰는 **사본**이다(옛 클라이언트용).
  훅이 직접 쓰지 않는다. `claudeSessionId`·`*LastSessionId`·`claudeInFlight`는 사실로 남긴다(resume·절전).
- setMeta는 세션마다 줄 세운다(두 곳이 같이 쓰면 한쪽 키가 사라지던 문제).

## Agent Bus (server/src/agent-*)

SQLite 기반 에이전트 메시징/작업큐. 현재 server.ts에서 **비활성**(null).

- `agent-types.ts` — AgentRecord, MessageEnvelope, TaskRecord
- `agent-bus.ts` — SQLite WAL + EventEmitter, heartbeat 90s stale
- `agent-api.ts` — REST + SSE 엔드포인트
- `agent-mcp.ts` — Claude Code MCP 어댑터 (10개 tool)
- `agent-file-bridge.ts` — 파일 기반 fallback (inbox/outbox)

활성화하면 SSE push로 폴링 없는 실시간 통보가 가능.

## Session 내부

- PTY 출력 → OutputRing (고정크기 버퍼, seq 기반 delta replay)
- WebSocket: CMD.DATA(입출력), CMD.SNAPSHOT(전체화면), CMD.ACK(수신확인)
- PTY 크기: 쓰기 뷰어는 붙어 있는 동안만 정한다. 첫 뷰어가 바꾸기 직전 크기를 기억했다가 마지막 쓰기 뷰어가
  떠나고 3초 뒤 되돌린다(`Session.viewerResize`). `ttym resize`·API resize는 그 기억을 바꾼다(`ownerResize`).
  ATTACH 로그에 `size=COLSxROWS`.
- HTTP: POST `/api/sessions/:id/send`, GET `/api/sessions/:id/screen`
- Workspace 저장: 인메모리 Map + workspaces.json (atomic write + microtask debounce)

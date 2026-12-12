import { readArgv } from './proc-argv.js';
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { readFile, writeFile, mkdir, rename as renameFs, readFile as readFileFs, unlink as unlinkFs } from 'node:fs/promises';
import { extname, resolve, basename as basenamePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { SessionManager } from './session-manager.js';
import { WorkspaceStore } from './workspace-store.js';
import headless from '@xterm/headless';
import { screenTail, tailCursor } from './screen-tail.js';
import { readerFeed } from './reader/index.js';
import { findAgyIn, listProcesses } from './reader/agy.js';
import { findCodexIn } from './reader/codex.js';
import { readTurn, renderFull, renderOutline } from './agent-turn.js';
import { InteractionStore, turnRange, type StopReport } from './interaction.js';
import { sweepRuntimeDir, sweepDropsDir } from './run-gc.js';
import { ConfigStore } from './config-file.js';
import { agentKindOf } from './agent-providers.js';
import { AgentTracker, hookEventFrom } from './agent-tracker.js';
import type { AgentView, HookEv } from './agent-state.js';
import { hookPatch, hookWaitingIsStale, hookWaitingOf, interruptedOf, parseHookEvent, screenShowsPrompt, staleTurnOutcome, STOP_HOOK_GRACE_MS, stopPatch, type HookEvent, type Interrupted } from './agent-hooks.js';
import { getHomeDir, drainSyncStats, type Session } from './session.js';
import { readMapPrompt, writeMapPrompt } from './map-prompt.js';
import { ViewerStore } from './viewer/store.js';
import { ViewerService } from './viewer/service.js';
import { handleViewerApi, handleViewContent, handleCanvasApi } from './viewer/http.js';
import { CanvasWatcher } from './viewer/canvas.js';
import { typeAndSubmit } from './submit.js';
import { claudeCwd, composerCatalog, composerFiles } from './composer.js';
import { MemoryPressure, throttleEvery } from './pressure.js';
import { AgentSleeper, findAgentProcess, psProcesses, psProcessesCached, readAgentStatus, turnIsStale, type SleepState } from './agent-sleep.js';
import { execFile } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { RemoteStore } from './remote/store.js';
import { gate, gateUpgrade, type RemoteContext } from './remote/http.js';
import { ConsumerStore, GrantStore, type Grant } from './embed/store.js';
import { SearchService } from './search/service.js';
import { userTextsOf } from './search/corpus.js';
import { handleEmbedHttp, EMBED_WS_PATH, workspaceOfFn, listenEmbedAdmin } from './embed/http.js';
import { authorizeInbound, canWrite, filterList, filterOutbound, outOfScope } from './embed/authorize.js';

let mapRefreshInFlight = false;
import { readFileSync as readFileSyncFs, writeFileSync as writeFileSyncFs, unlinkSync, chmodSync, mkdirSync } from 'node:fs';
import { CMD, encode, encodeData, encodeSnapshot, decodeClientFrame, toBuffer, jsonPayload, parseJson } from './protocol.js';
import { API_VERSION, MIN_API_VERSION, PRODUCT_VERSION, EMBED_API_VERSION, EMBED_SDK_VERSION, isRuntimeMetaKey, runtimeMetaKeys, isRuntimeOnlyPatch, READER_MARKUP_GUIDE, readerMarkupEnabled, type ScreenRun } from '@ttym/protocol';

const DEFAULT_SHELL = process.env.SHELL || '/bin/bash';

const BATCH_MS = 4;
const MAX_BATCH_BYTES = 64 * 1024;
const IMMEDIATE_THRESHOLD = 512; // bytes — flush immediately for interactive typing
const WS_HIGH_WATER = 1 << 20;
// Comfortably under the ~125s idle cutoff measured on the tunnel path, and
// under the 100s Cloudflare documents, with room for one lost round.
const WS_PING_INTERVAL_MS = 30_000;
/** A loop stall this long (or a window at 50%+ CPU) earns a LAG log line. */
const LOOP_LAG_LOG_MS = 200;
// Ack-based viewer backpressure (vscode terminal model): measure what the
// client has *parsed*, not what the network delivered. Wide hysteresis keeps
// the stream from stuttering at the boundary.
const ACK_HIGH_WATER = 256 * 1024;
const ACK_LOW_WATER = 16 * 1024;
/** Drag-and-drop upload ceiling — a delivery mechanism, not a file store. */
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Delta replay above this falls back to one capped snapshot (tmux attach model). */
const REPLAY_MAX_BYTES = 64 * 1024;
/** Replay chunks merge into frames of about this size. */
const REPLAY_FRAME_BYTES = 16 * 1024;
/** ACK를 안 보내는 연결의 송신 기록 상한 (recordSent) */
const MAX_UNACKED_ENTRIES = 4096;
const WS_LOW_WATER = 1 << 18;

const DEBUG = true;
const log = (...args: unknown[]) => DEBUG && console.log(`[srv ${new Date().toISOString().slice(11, 23)}]`, ...args);
/**
 * View pause/resume fires on every browser visibilitychange, once per attached
 * session — tab-switching alone wrote 47,000 lines into one 60MB stretch of the
 * log. Lifecycle (ATTACH, WS close, HELLO) stays; this is the noise floor.
 */
const VERBOSE = process.env.TTYM_DEBUG === '1';
const trace = (...args: unknown[]) => VERBOSE && log(...args);

const SERVER_DIR = fileURLToPath(new URL('.', import.meta.url));
// Works both from source (packages/server/src/) and bundle (dist/)
const DEMO_DIST_DIR = (() => {
  const fromSource = resolve(SERVER_DIR, '../../web/dist');
  const fromBundle = resolve(SERVER_DIR, '../packages/web/dist');
  try { require('fs').statSync(fromSource); return fromSource; } catch {}
  return fromBundle;
})();

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  // PDF.js ships its worker as .mjs; a module import refuses anything but a JS MIME type.
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * An agent-active flag with no expiry is a defect: it is set and cleared by
 * single hook curls, and one lost Stop (server restart window, crash) left a
 * tab dot pulsing for five days. The activity hook re-stamps agentActiveAt on
 * every write, so a genuinely running turn stays fresh; a flag whose stamp
 * has aged out — or that has no stamp at all (fossils from before this
 * existed) — reads as idle.
 */
export const AGENT_ACTIVE_TTL_MS = 15 * 60_000;
/**
 * Claude is active while a prompt's turn is open (UserPromptSubmit … Stop). claudeActive alone
 * is also set by SessionStart — at launch, after /compact or /clear — and no Stop follows those,
 * so a pane that had only booted or compacted read as working for fifteen minutes. The activity
 * hook re-stamps agentActiveAt on every tool call, so a long turn does not age out either.
 * Codex has no prompt hook: its flag is all there is.
 */
export function agentIsActive(meta: Record<string, unknown>, now = Date.now()): boolean {
  const claude = meta.claudeActive === true && meta.claudeTurnOpen === true;
  if (!claude && meta.codexActive !== true) return false;
  const stamp = meta.agentActiveAt;
  return typeof stamp === 'number' && now - stamp < AGENT_ACTIVE_TTL_MS;
}

function safeSend(ws: WebSocket, data: Uint8Array): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try { ws.send(data); return true; } catch { return false; }
}

function isSafeAssetPath(pathname: string): boolean {
  return !pathname.includes('..');
}

/**
 * 캐시 정책은 파일 성격이 정한다.
 *
 * vite가 자산 이름에 내용 해시를 박으므로(index-ahgPC7aj.js) 그 파일들은 내용이
 * 바뀌면 이름도 바뀐다 — 오래 캐시해도 낡은 것을 볼 일이 없다. 반면 index.html은
 * 그 해시를 가리키는 지도라서 캐시하면 안 된다. 지도만 낡으면 브라우저가 이미
 * 사라진 번들을 찾아가 빈 화면이 된다.
 *
 * 전에는 둘 다 max-age=300 이었다. 한 번 빌드할 때마다 5분짜리 시한폭탄이 깔린
 * 셈이라, 실제로 폰과 데스크톱에서 세 번 빈 화면을 봤다.
 */
function cacheControlFor(filePath: string): string {
  // /assets/ 아래는 해시가 붙은 빌드 산출물이다
  if (filePath.includes('/assets/')) return 'public, max-age=31536000, immutable';
  if (filePath.endsWith('.html')) return 'no-cache';
  // 폰트처럼 이름이 고정된 것은 짧게 — 바꿀 때 URL 쿼리로 무효화한다
  return 'public, max-age=300';
}

async function serveStaticFile(res: ServerResponse, filePath: string): Promise<boolean> {
  try {
    const body = await readFile(filePath);
    const contentType = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Cache-Control': cacheControlFor(filePath),
      'Content-Type': contentType,
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

function handleDemoApp(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = decodeURIComponent(url.pathname);

  if (path.startsWith('/api/') || path === '/api' || path === '/ws') return false;
  if (!isSafeAssetPath(path)) {
    res.writeHead(400);
    res.end('invalid path');
    return true;
  }

  void (async () => {
    const assetPath = path === '/' ? '/index.html' : path;
    const requestedFile = resolve(DEMO_DIST_DIR, `.${assetPath}`);

    if (extname(assetPath)) {
      if (await serveStaticFile(res, requestedFile)) return;
      res.writeHead(404);
      res.end('not found');
      return;
    }

    if (await serveStaticFile(res, requestedFile)) return;

    const served = await serveStaticFile(res, resolve(DEMO_DIST_DIR, 'index.html'));
    if (!served) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('demo build not found: run `pnpm --dir packages/web build`');
    }
  })().catch((error) => {
    console.error('Static serve error:', error);
    if (!res.headersSent) res.writeHead(500);
    res.end('internal error');
  });

  return true;
}

interface SessionBatch {
  seq: number;
  data: Buffer;
}

interface SessionBatcher {
  pending: SessionBatch[];
  pendingBytes: number;
  timer: NodeJS.Timeout | null;
  pausedForBackpressure: boolean;
  drainTimer: NodeJS.Timeout | null;
  pausedView: boolean;
  /** Client has acked at least once — enables ack accounting; without it we
   *  fall back to bufferedAmount so a non-acking consumer is never frozen. */
  acking: boolean;
  sentEntries: Array<{ seq: number; bytes: number }>;
  unackedBytes: number;
  lastSentSeq: number;
}

// ───── ACK 추적 (viewer별) ─────
// viewerId → { sessionId → lastAckSeq }
const viewerAcks = new Map<string, Map<number, number>>();

function updateViewerAck(viewerId: string, sessionId: number, seq: number) {
  let m = viewerAcks.get(viewerId);
  if (!m) { m = new Map(); viewerAcks.set(viewerId, m); }
  m.set(sessionId, seq);
}

function removeViewerAcks(viewerId: string) {
  viewerAcks.delete(viewerId);
}

/** 모든 viewer의 ACK 중 최소값 기준으로 ring trim */
function minAckTrim(manager: SessionManager, sessionId: number) {
  let minAck = Infinity;
  for (const [, m] of viewerAcks) {
    const ack = m.get(sessionId);
    if (ack !== undefined && ack < minAck) minAck = ack;
  }
  if (minAck < Infinity) {
    manager.get(sessionId)?.ring.trimTo(minAck);
  }
}

export interface TtymServer {
  manager: SessionManager;
  agentBus: unknown | null;
  wss: WebSocketServer;
  httpServer: ReturnType<typeof createHttpServer>;
  close: () => Promise<void>;
}

// ───── HTTP API ─────

let bootSafeMode = false;

/** 충돌 메시지 → 기계가 읽는 code. null이면 충돌이 아니다(400). */
function conflictCode(message: string): string | null {
  if (/member name .*already exists|name already (exists|taken)/i.test(message)) return 'member_name_taken';
  if (/already belongs to workspace/.test(message)) return 'session_in_other_workspace';
  if (/workspace name .*already exists/.test(message)) return 'workspace_name_taken';
  if (/already exists/.test(message)) return 'already_exists';
  return null;
}

/**
 * 저장된 화면(ANSI)을 임시 터미널에 그려 평문 행으로. 잠든 pane의 화면은 살아 있는 버퍼에 없다.
 * 저장된 화면에는 폭이 없고, 자는 동안 다른 뷰어가 PTY 크기를 바꿀 수 있다 — 지금 폭에 그리면
 * 줄이 접힌다. 행마다 줄바꿈이 있으니 넉넉한 폭에 그리고 행 끝 공백을 버린다.
 */
async function renderText(ansi: string, cols: number, rows: number): Promise<string> {
  const term = new headless.Terminal({ cols, rows, allowProposedApi: true });
  await new Promise<void>((r) => term.write(ansi, () => r()));
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < term.rows; i++) out.push(buf.getLine(buf.viewportY + i)?.translateToString(true) ?? '');
  term.dispose();
  return out.join('\n').replace(/\s+$/, '');
}

/** 자는 pane의 얼린 화면에서 아래 줄을 읽는다. renderText와 같은 이유로 폭을 넉넉히 잡는다. */
async function renderTail(ansi: string, cols: number, rows: number, max: number): Promise<{ rows: ScreenRun[][]; cursor: { x: number; y: number } | null }> {
  const term = new headless.Terminal({ cols, rows, allowProposedApi: true });
  await new Promise<void>((r) => term.write(ansi, () => r()));
  const out = { rows: screenTail(term, max), cursor: tailCursor(term, max) };
  term.dispose();
  return out;
}

export { utf8Pieces } from './submit.js';

/**
 * The agent whose composer submit.ts watches; null = a shell. A pane just started has no SessionStart
 * in its meta yet — exactly the pane that most needs watching — so the process tree answers then.
 */
async function submitAgentOf(session: Session, meta: Record<string, unknown>, tracker?: AgentTracker): Promise<'claude' | 'codex' | null> {
  const tracked = tracker?.view(session.id)?.agent;
  if (tracked) return tracked.kind === 'agy' ? null : tracked.kind;
  // What runs now, not what meta remembers: a pane that once ran Codex keeps codex* keys (and an old Codex hook stamps
  // codexLastStartedAt), so meta called a Claude pane "codex" and submit waited 15 s for a › that never came.
  // Fresh: a list from before the pane started does not have its agent.
  const procs = session.childPid ? await psProcessesCached(500).catch(() => null) : null;
  if (procs) return findAgentProcess(procs, session.childPid!)?.kind ?? null;
  const kind = agentKindOf(meta);
  return kind ? (kind === 'claude-code' ? 'claude' : 'codex') : null;
}

/** Claude panes on a permission prompt or dialog → what for. Filled by the waiting sweep. */
/** Ends the await a turn answered (server main): the turn's start says whether it is that await's turn. */
type SettleTurn = (id: number, end: { startedAt: number | null; outcome: string; hook: HookEv | null }, report?: StopReport) => void;

/**
 * How deliver uses the state machine: wait while the agent boots, and take its UserPromptSubmit carrying our text
 * as the proof the prompt went in (the screen is only the fallback for agents without that hook).
 */
function deliverChecks(tracker: AgentTracker | undefined, id: number, text: string, since: number) {
  if (!tracker) return {};
  const squash = (t: string) => t.replace(/\s+/g, '');
  const head = squash(text).slice(0, 40);
  return {
    ready: () => tracker.view(id).agent?.phase !== 'booting',
    confirmed: head ? () => tracker.promptsSince(id, since).some((p) => { const q = squash(p); return q.includes(head) || (q.length >= 12 && head.includes(q.slice(0, 40))); }) : undefined,
  };
}

/** An agent on a permission prompt or a question reads Enter as "pick the highlighted answer": typing is refused. */
function refusedFor(tracker: AgentTracker | undefined, id: number, sleeping: boolean): string | null {
  if (!tracker || sleeping) return null;
  const a = tracker.view(id).agent;
  return a?.phase === 'waiting' ? `the agent is waiting for an answer (${a.waiting?.for ?? 'input'}) — answer it first` : null;
}

/** The reply a Stop hook carried, for the turn end the state machine is about to report (keyed by pane). */
const pendingReports = new Map<number, StopReport>();

/** CMD.AGENT / agent-states: the legacy fields plus the full state (v2: agent, lastTurn). */
function agentPushOf(v: AgentView, sleep: SleepState | null) {
  return { sessionId: v.pane, kind: v.kind, active: v.active, sleep, waiting: v.waiting, interrupted: v.interrupted, agent: v.agent, lastTurn: v.lastTurn };
}

const agentWaiting = new Map<number, string>();

/** What a pane waits for: Claude's status file (the sweep) first, else a prompt its hooks saw open. */
function waitingOf(sessionId: number, meta: Record<string, unknown>): string | null {
  return agentWaiting.get(sessionId) ?? hookWaitingOf(meta)?.for ?? null;
}

function handleHttpApi(manager: SessionManager, workspaceStore: WorkspaceStore, interactions: InteractionStore, config: ConfigStore, req: IncomingMessage, res: ServerResponse, onAgentMeta?: (sessionId: number, meta: Record<string, unknown>) => void, onConfigChange?: (values: Record<string, string>) => void, viewer?: { store: ViewerStore; service: ViewerService }, sleeper?: AgentSleeper, search?: SearchService, tracker?: AgentTracker, settleTurn?: SettleTurn): boolean {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  // A sandboxed <iframe> (the viewer's local HTML) has an opaque origin and
  // sends `Origin: null`. With `*` below it could still call PATCH/DELETE
  // here; that one origin is refused before anything else.
  if (req.headers.origin === 'null') { res.writeHead(403); res.end('forbidden origin'); return true; }

  // No CORS headers: the web UI is served from this origin (Vite dev proxies
  // it), so no other site gets to read these responses. remote/http.ts `gate`
  // already refused cross-site writes before this point.
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }

  const json = (status: number, body: unknown) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'Connection': 'close',
    });
    res.end(payload);
  };

  const readBody = (): Promise<string> => new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => resolve(body));
  });

  // /api/sessions/:id/views — viewer tabs (`ttym open`); /canvas — `ttym canvas`. Both live in viewer/http.ts.
  const viewerDeps = viewer ? {
    store: viewer.store, service: viewer.service,
    sessionExists: (id: number) => !!manager.get(id), json, readBody, log,
    sessionCwd: async (id: number) => { const meta = await manager.getMeta(id); return typeof meta.cwd === 'string' ? meta.cwd : undefined; },
  } : null;
  if (viewerDeps && handleViewerApi(req, path, viewerDeps)) return true;
  if (viewerDeps && handleCanvasApi(req, path, url.searchParams, viewerDeps)) return true;

  // POST /api/upload?name=<filename> — the web half of file drag-and-drop.
  // A browser cannot learn a dropped file's real path (by design), so the
  // lineage inverts: the CONTENT travels here, lands in ~/.ttym/drops under
  // its original name, and the returned path is what gets typed into the
  // pane. The vibetunnel model, with Finder-style dedupe instead of uuids —
  // the agent reads the filename in the prompt, so the filename should mean
  // something. Native surfaces (desktop) never call this; they have the real
  // path.
  if (path === '/api/upload' && req.method === 'POST') {
    const rawName = url.searchParams.get('name') ?? '';
    // basename()은 신뢰 경계다 — 클라이언트가 보낸 이름의 경로 성분은 버린다.
    const safeName = basenamePath(rawName).replace(/^\.+/, '').trim();
    if (!safeName) { json(400, { error: 'name required' }); return true; }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > UPLOAD_MAX_BYTES) {
        aborted = true;
        json(413, { error: `file exceeds ${UPLOAD_MAX_BYTES / 1024 / 1024}MB limit` });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      void (async () => {
        const dir = resolve(getHomeDir(), 'drops');
        await mkdir(dir, { recursive: true });
        const dot = safeName.lastIndexOf('.');
        const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
        const ext = dot > 0 ? safeName.slice(dot) : '';
        // Finder-style collision handling: image.png, image-2.png, … The 'wx'
        // flag makes each claim atomic, so two same-name drops cannot land on
        // one file even if they race.
        for (let i = 1; i <= 100; i++) {
          const candidate = i === 1 ? safeName : `${stem}-${i}${ext}`;
          const target = resolve(dir, candidate);
          try {
            await writeFile(target, Buffer.concat(chunks, total), { flag: 'wx' });
            log(`UPLOAD ${candidate} ${total}B`);
            json(201, { path: target, name: candidate, bytes: total });
            return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
        }
        json(507, { error: 'too many name collisions' });
      })().catch(() => { if (!res.headersSent) json(500, { error: 'write failed' }); });
    });
    return true;
  }

  // GET|PATCH /api/config — the flat key=value file, served so every surface
  // (web, desktop, each window) reads and writes the same truth.
  if (path === '/api/config') {
    if (req.method === 'GET') {
      json(200, { values: config.get() });
      return true;
    }
    if (req.method === 'PATCH') {
      readBody().then(async (body) => {
        try {
          const patch = JSON.parse(body);
          if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
            json(400, { error: 'body must be an object of key: string|null' });
            return;
          }
          for (const value of Object.values(patch)) {
            if (value !== null && typeof value !== 'string') {
              json(400, { error: 'values must be strings, or null to delete' });
              return;
            }
          }
          const values = await config.patch(patch as Record<string, string | null>);
          log(`CONFIG PATCH keys=${Object.keys(patch).join(',')}`);
          onConfigChange?.(values);
          json(200, { values });
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // GET /api/version — lets a client refuse an incompatible server
  if (path === '/api/version' && req.method === 'GET') {
    json(200, { apiVersion: API_VERSION, minApiVersion: MIN_API_VERSION, version: PRODUCT_VERSION, role: 'ttym-server', embed: { api: EMBED_API_VERSION, sdk: EMBED_SDK_VERSION }, ...(bootSafeMode ? { safeMode: true } : {}) });
    return true;
  }

  // GET /api/hosts — 다른 머신의 이름과 웹 주소(~/.ttym/hosts.json). 웹이 터미널 속 box%78을 링크로 만든다.
  // ssh 접속 정보는 CLI만 쓰므로 내보내지 않는다.
  if (path === '/api/hosts' && req.method === 'GET') {
    let hosts: Array<{ name: string; url: string }> = [];
    try {
      const raw = JSON.parse(readFileSyncFs(resolve(getHomeDir(), 'hosts.json'), 'utf8')) as Record<string, { url?: unknown }>;
      hosts = Object.entries(raw)
        .filter(([, entry]) => typeof entry?.url === 'string' && /^https?:\/\//.test(entry.url as string))
        .map(([name, entry]) => ({ name, url: (entry.url as string).replace(/\/+$/, '') }));
    } catch {}
    json(200, { hosts });
    return true;
  }

  // GET /api/sessions
  if (path === '/api/sessions' && req.method === 'GET') {
    json(200, manager.list());
    return true;
  }

  // POST /api/sessions — create
  if (path === '/api/sessions' && req.method === 'POST') {
    readBody().then(async (body) => {
      try {
        const opts = body ? JSON.parse(body) : {};
        const cmd = Array.isArray(opts.cmd) ? opts.cmd : [DEFAULT_SHELL];
        const cols = opts.cols || 80;
        const rows = opts.rows || 24;
        const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : undefined;
        const verify = opts.verify === true;
        const session = await manager.create(cmd, cols, rows, cwd);
        log(`HTTP CREATE session=${session.id} pid=${session.pid} verify=${verify}`);

        if (verify) {
          // Wait up to 2s to detect early PTY exit (invalid command)
          const earlyExit = await new Promise<boolean>((resolve) => {
            if (session.isDead) { resolve(true); return; }
            const timer = setTimeout(() => resolve(false), 2000);
            session.onExit(() => {
              clearTimeout(timer);
              resolve(true);
            });
          });

          if (earlyExit) {
            log(`HTTP CREATE session=${session.id} early exit detected, cleaning up`);
            manager.destroy(session.id);
            json(422, { error: 'command exited immediately', sessionId: session.id });
            return;
          }
        }

        json(201, session.info());
      } catch (e) {
        console.error('HTTP CREATE error:', e);
        json(500, { error: String(e) });
      }
    });
    return true;
  }

  // GET /api/sessions/:id
  const sessionMatch = path.match(/^\/api\/sessions\/(\d+)$/);
  if (sessionMatch) {
    const id = parseInt(sessionMatch[1], 10);
    const session = manager.get(id);

    if (req.method === 'GET') {
      if (!session || session.isDead) { json(404, { error: 'not found' }); return true; }
      json(200, session.info());
      return true;
    }

    // DELETE /api/sessions/:id
    if (req.method === 'DELETE') {
      manager.destroy(id);
      // 죽인 세션이 워크스페이스 멤버로 남으면 status 'missing' 유령 창이 attach를 반복한다.
      for (const ws of workspaceStore.list()) {
        if (ws.members.some((m) => m.sessionId === id)) workspaceStore.removeMember(ws.id, id);
      }
      log(`HTTP DESTROY session=${id}`);
      json(200, { ok: true });
      return true;
    }
  }

  // POST /api/sessions/:id/send — send keys
  // POST /api/sessions/:id/interactions — submit a prompt, wait for the answer
  const interactionsMatch = path.match(/^\/api\/sessions\/(\d+)\/interactions$/);
  if (interactionsMatch && req.method === 'POST') {
    const id = parseInt(interactionsMatch[1], 10);
    readBody().then(async (body) => {
      const session = manager.get(id);
      if (!session || session.isDead) { json(404, { error: 'not found' }); return; }
      let prompt: string;
      let timeoutMs = 120_000;
      let submit: string = 'cr';
      try {
        const parsed = JSON.parse(body);
        prompt = parsed.prompt;
        if (typeof prompt !== 'string') { json(400, { error: 'prompt must be string' }); return; }
        if (typeof parsed.timeoutMs === 'number') timeoutMs = parsed.timeoutMs;
        if (typeof parsed.submit === 'string') submit = parsed.submit;
      } catch {
        json(400, { error: 'invalid body' }); return;
      }

      const refused = submit === 'cr' ? refusedFor(tracker, id, Boolean(sleeper?.stateOf(id))) : null;
      if (refused) { json(409, { error: refused, waiting: tracker?.view(id).waiting ?? null }); return; }
      // Mark before writing: output that arrives between the two would
      // otherwise fall outside the range and be dropped from the transcript.
      const sentAt = Date.now();
      const interaction = interactions.start(session, prompt);
      // Interactive TUIs read Enter as CR; a shell wants LF. Neither is right
      // for both, so the caller says which, defaulting to the agent case.
      // How the text goes in and the Enter after it: submit.ts.
      const meta = await manager.getMeta(id).catch(() => ({}));
      // Only an Enter that is a CR has a composer to watch; a shell's LF needs no lookup.
      const agent = submit === 'cr' ? await submitAgentOf(session, meta as Record<string, unknown>, tracker) : null;
      const typed = await typeAndSubmit(session, prompt, {
        submit: submit === 'lf' ? 'lf' : submit === 'cr' ? 'cr' : 'none',
        agent: agent,
        blind: Boolean(sleeper?.stateOf(id)),
        ...(agent ? deliverChecks(tracker, id, prompt, sentAt) : {}),
      });
      // Still in the composer after the retry: no turn will start, and no Stop will come.
      if (typed.submitted === false) {
        void interactions.finish(session, 'failed', meta as Record<string, unknown>, {}, { at: Date.now(), reason: 'stuck', message: 'the prompt stayed in the composer' });
      }
      log(`HTTP INTERACTION session=${id} id=${interaction.id} len=${prompt.length}${agent ? ` agent=${agent}` : ''}${typed.waitedMs ? ` waited=${typed.waitedMs}ms` : ''}${typed.retried ? ' retried' : ''}${typed.submitted === false ? ' stuck' : ''}`);

      const settled = await interactions.wait(interaction.id, timeoutMs);
      if (settled && settled.status !== 'pending') { json(200, { interaction: settled }); return; }
      // Still running. Hand back a handle instead of a wrong answer.
      res.setHeader('Location', `/api/sessions/${id}/interactions/${interaction.id}`);
      json(202, { interaction: settled ?? interaction });
    });
    return true;
  }

  // GET /api/sessions/:id/interactions/:iid — resume waiting on a 202
  const interactionGet = path.match(/^\/api\/sessions\/(\d+)\/interactions\/([A-Za-z0-9_]+)$/);
  if (interactionGet && req.method === 'GET') {
    const iid = interactionGet[2];
    const waitMs = parseInt(url.searchParams.get('wait') || '0', 10) || 0;
    const existing = interactions.get(iid);
    if (!existing) { json(404, { error: 'not found' }); return true; }
    if (existing.status !== 'pending' || waitMs <= 0) { json(200, { interaction: existing }); return true; }
    interactions.wait(iid, waitMs).then((settled) => {
      const current = settled ?? existing;
      if (current.status !== 'pending') { json(200, { interaction: current }); return; }
      res.setHeader('Location', path);
      json(202, { interaction: current });
    });
    return true;
  }

  // GET /api/interactions/:iid?detail=outline|full — 끝난 턴을 transcript에서 다시 읽는다.
  // 세션 번호 없이 id만으로 — await 결과에 찍힌 id 하나로 더 볼 수 있게.
  const turnMatch = path.match(/^\/api\/interactions\/([A-Za-z0-9_]+)$/);
  if (turnMatch && req.method === 'GET') {
    const existing = interactions.get(turnMatch[1]);
    if (!existing) { json(404, { error: 'not found' }); return true; }
    const detail = url.searchParams.get('detail');
    if (!detail) { json(200, { interaction: existing }); return true; }
    if (!existing.turnPath) { json(200, { interaction: existing, detail: null, reason: 'no structured transcript for this turn' }); return true; }
    readTurn(turnRange(existing, existing.completedAt))
      .then((events) => json(200, { interaction: existing, detail: detail === 'full' ? renderFull(events) : renderOutline(events) }))
      .catch((e) => json(500, { error: `transcript unreadable: ${(e as Error).message}` }));
    return true;
  }

  // GET /api/internal/reader-markup — what the Claude SessionStart hook prints as context. Empty unless
  // config `reader-markup` is on (off by default). Served here, not read from the CLI, so a hook never depends on
  // which `ttym` is on PATH (same reason the other hooks speak HTTP).
  if (path === '/api/internal/reader-markup' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(readerMarkupEnabled(config.get()) ? READER_MARKUP_GUIDE : '');
    return true;
  }

  // POST /api/internal/sessions/:id/event — every agent hook (scripts/ttym-agent-hook.sh): one event into the state
  // machine (agent-tracker.ts). Session ids and Claude's in-flight list go to meta as facts for resume and sleep.
  const eventMatch = path.match(/^\/api\/internal\/sessions\/(\d+)\/event$/);
  if (eventMatch && req.method === 'POST' && tracker) {
    const id = parseInt(eventMatch[1], 10);
    readBody().then(async (raw) => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw); } catch { json(400, { error: 'invalid body' }); return; }
      const ev = hookEventFrom(body, Date.now());
      if (!ev) { json(400, { error: 'unknown event' }); return; }
      const session = manager.get(id);
      if (!session) { json(404, { error: 'not found' }); return; }
      const ends = (ev.name === 'Stop' || ev.name === 'StopFailure' || ev.name === 'SessionEnd' || ev.name === 'Interrupt') && !ev.agentId;
      const report: StopReport = {};
      if (typeof body.reply === 'string') report.reply = body.reply;
      if (typeof body.transcriptPath === 'string') report.transcriptPath = body.transcriptPath;
      if (ev.turnId && ev.kind === 'codex') report.turnId = ev.turnId;
      if (ends) pendingReports.set(id, report);
      const view = await tracker.ingest(id, ev);
      if (ends) pendingReports.delete(id);
      const facts: Record<string, unknown> = {};
      const k = ev.kind === 'codex' ? 'codex' : 'claude';
      if (ev.sessionId && (view.agent?.sessionId === ev.sessionId || view.lastSessionId?.id === ev.sessionId)) {
        facts[`${k}LastSessionId`] = ev.sessionId;
        facts[`${k}SessionId`] = ev.name === 'SessionEnd' ? null : ev.sessionId;
      }
      const detail = body.inFlight && typeof body.inFlight === 'object' ? (body.inFlight as Record<string, unknown>).detail : undefined;
      if (ev.name === 'Stop' && ev.kind === 'claude' && detail && typeof detail === 'object') facts.claudeInFlight = { ...(detail as object), at: Math.floor(Date.now() / 1000) };
      if (Object.keys(facts).length) await manager.setMeta(id, facts).catch(() => {});
      if (ev.name === 'SessionStart') sleeper?.noteAgentStart(id);
      if (ev.name !== 'PostToolUse' && ev.name !== 'PreToolUse') log(`AGENT EVENT session=${id} ${ev.kind} ${ev.name}${ev.pid ? ` pid=${ev.pid}` : ''}${ev.agentId ? ` agent=${ev.agentId}` : ''} → ${view.agent ? `${view.agent.kind}:${view.agent.phase}` : 'none'}`);
      json(200, { ok: true, phase: view.agent?.phase ?? null });
    });
    return true;
  }

  // GET /api/agents — the state machine's answer for every pane (AgentView, agent-state.ts).
  if (path === '/api/agents' && req.method === 'GET' && tracker) {
    json(200, { agents: tracker.all() });
    return true;
  }

  // POST /api/internal/sessions/:id/agent — agent-state writes from hooks.
  // Accepts only runtime keys; everything else belongs on the public meta.
  const agentMetaMatch = path.match(/^\/api\/internal\/sessions\/(\d+)\/agent$/);
  if (agentMetaMatch && req.method === 'POST') {
    const id = parseInt(agentMetaMatch[1], 10);
    readBody().then(async (body) => {
      try {
        const patch = JSON.parse(body);
        if (typeof patch !== 'object' || patch === null || !isRuntimeOnlyPatch(patch)) {
          json(400, { error: 'body must be an object of runtime keys only' });
          return;
        }
        // Server stamps liveness itself — hooks only say "active", the clock
        // that decides how long that claim holds is not theirs to set.
        if (patch.claudeActive === true || patch.codexActive === true) {
          patch.agentActiveAt = Date.now();
          // Claude: a turn is open from UserPromptSubmit (active, no source) until the
          // next Stop. SessionStart also says "active" but names its source — a boot.
          // Codex has no prompt hook; its SessionStart looks the same as a turn, so no flag.
          if (patch.claudeActive === true && patch.claudeSource === undefined) { patch.claudeTurnOpen = true; patch.claudeTurnAt = patch.agentActiveAt; }
        }
        if (patch.claudeActive === false) patch.claudeTurnOpen = false;
        if (tracker) {
          // Old hook scripts: what they say goes to the state machine; meta keeps only the conversation ids.
          const at = Date.now();
          if (typeof patch.claudeSessionId === 'string' && patch.claudeSource !== undefined) void tracker.ingest(id, { type: 'hook', at, kind: 'claude', name: 'SessionStart', sessionId: patch.claudeSessionId, source: String(patch.claudeSource) });
          else if (patch.claudeActive === true) void tracker.ingest(id, { type: 'hook', at, kind: 'claude', name: 'UserPromptSubmit' });
          if (typeof patch.codexSessionId === 'string') void tracker.ingest(id, { type: 'hook', at, kind: 'codex', name: 'SessionStart', sessionId: patch.codexSessionId });
          for (const key of ['claudeActive', 'claudeTurnOpen', 'claudeTurnAt', 'agentActiveAt', 'codexActive', 'claudeSource']) delete patch[key];
        }
        const merged = await manager.setMeta(id, patch);
        log(`AGENT META session=${id} keys=${Object.keys(patch).join(',')}`);
        // A SessionStart (session id + source) while the pane is waking: the agent is up.
        // Codex's SessionStart carries only the id (its Stop writes null, never a string).
        if ((typeof patch.claudeSessionId === 'string' && patch.claudeSource !== undefined) || typeof patch.codexSessionId === 'string') sleeper?.noteAgentStart(id);
        onAgentMeta?.(id, merged as Record<string, unknown>);
        json(200, merged);
      } catch {
        json(400, { error: 'invalid body' });
      }
    });
    return true;
  }

  // POST /api/internal/sessions/:id/hook — Claude's activity hook: one event, the server decides what it means (agent-hooks.ts).
  const hookMatch = path.match(/^\/api\/internal\/sessions\/(\d+)\/hook$/);
  if (hookMatch && req.method === 'POST') {
    const id = parseInt(hookMatch[1], 10);
    readBody().then(async (body) => {
      let event: HookEvent | null = null;
      try { event = parseHookEvent(JSON.parse(body)); } catch { /* answered below */ }
      if (!event) { json(400, { error: 'body must be { event, … }' }); return; }
      if (!manager.get(id)) { json(404, { error: 'not found' }); return; }
      if (tracker) {
        const ev = hookEventFrom({ event: event.event, agentId: event.agentId, tool: event.tool, notificationType: event.notificationType }, Date.now());
        if (ev) void tracker.ingest(id, ev);
        json(200, { ok: true, changed: true });
        return;
      }
      try {
        const meta = await manager.getMeta(id);
        const patch = hookPatch(event, meta, Date.now());
        if (!patch) { json(200, { ok: true, changed: false }); return; }
        const merged = await manager.setMeta(id, patch) as Record<string, unknown>;
        if (event.event !== 'PostToolUse' && event.event !== 'PreToolUse') log(`AGENT HOOK session=${id} event=${event.event}${event.agentId ? ` agent=${event.agentId}` : ''} keys=${Object.keys(patch).join(',')}`);
        onAgentMeta?.(id, merged);
        json(200, { ok: true, changed: true });
      } catch {
        json(500, { error: 'meta write failed' });
      }
    });
    return true;
  }

  // POST /api/internal/sessions/:id/stop — agent hook entry point
  const stopMatch = path.match(/^\/api\/internal\/sessions\/(\d+)\/stop$/);
  if (stopMatch && req.method === 'POST') {
    const id = parseInt(stopMatch[1], 10);
    readBody().then((body) => {
      const session = manager.get(id);
      if (!session) { json(404, { error: 'not found' }); return; }
      // Claude reports Stop, StopFailure and SessionEnd; only the first means
      // the agent answered. The rest still end the wait — an agent that died
      // is not going to reply, and blocking to timeout would misreport that.
      let outcome: 'completed' | 'failed' = 'completed';
      let event = 'Stop';
      // 훅이 에이전트의 Stop 입력에서 그대로 옮겨 온 것: 마지막 답, transcript 경로, (Codex) turn id.
      const report: StopReport = {};
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (typeof parsed.event === 'string') event = parsed.event;
        if (parsed.event === 'StopFailure' || parsed.event === 'SessionEnd') outcome = 'failed';
        if (parsed.outcome === 'failed') outcome = 'failed';
        if (typeof parsed.reply === 'string') report.reply = parsed.reply;
        if (typeof parsed.transcriptPath === 'string') report.transcriptPath = parsed.transcriptPath;
        if (typeof parsed.turnId === 'string') report.turnId = parsed.turnId;
      } catch { /* an empty or malformed body is treated as a plain Stop */ }
      if (tracker && settleTurn) {
        const kind = tracker.view(id).agent?.kind === 'codex' || report.turnId ? 'codex' as const : 'claude' as const;
        const name = event === 'StopFailure' || event === 'SessionEnd' ? event : 'Stop';
        pendingReports.set(id, report);
        void tracker.ingest(id, { type: 'hook', at: Date.now(), kind, name, ...(report.turnId ? { turnId: report.turnId } : {}) })
          .finally(() => pendingReports.delete(id));
        json(200, { ok: true });
        return;
      }
      void manager.getMeta(id).catch(() => ({})).then(async (meta) => {
        // How the turn ended, for agent-states: an API error is an interruption, not a rest.
        if (agentKindOf(meta as Record<string, unknown>) === 'claude-code') {
          const patch = stopPatch(event, report.reply, meta as Record<string, unknown>, Date.now());
          if (Object.keys(patch).length) {
            meta = await manager.setMeta(id, patch).catch(() => meta);
            onAgentMeta?.(id, meta as Record<string, unknown>);
          }
        }
        const interrupted = event === 'StopFailure' ? interruptedOf(meta as Record<string, unknown>) : null;
        const settled = await interactions.finish(session, outcome, meta as Record<string, unknown>, report, interrupted ?? undefined);
        log(`HTTP STOP session=${id} outcome=${outcome} interaction=${settled?.id ?? 'none'} source=${settled?.transcriptSource ?? '-'}`);
        json(200, { ok: true, interaction: settled });
      });
    });
    return true;
  }

  // Agent sleep: POST /api/sessions/:id/sleep · /wake · /dismiss · /restart, GET /api/agent-sleep · /api/agent-processes
  const sleepMatch = path.match(/^\/api\/sessions\/(\d+)\/(sleep|wake|dismiss)$/);
  if (sleepMatch && req.method === 'POST') {
    const id = parseInt(sleepMatch[1], 10);
    const verb = sleepMatch[2];
    if (!sleeper) { json(503, { error: 'sleep not available' }); return true; }
    readBody().then(async () => {
      const r = verb === 'sleep' ? await sleeper.sleep(id, 'manual') : verb === 'wake' ? await sleeper.wake(id, 'manual') : await sleeper.dismiss(id);
      if (r.ok) json(200, { ok: true, sleep: sleeper.stateOf(id) });
      else json(409, { error: r.error, sleep: sleeper.stateOf(id) });
    });
    return true;
  }
  // POST /api/sessions/:id/restart — down and back up on the same conversation (ttym agent restart).
  const restartMatch = path.match(/^\/api\/sessions\/(\d+)\/restart$/);
  if (restartMatch && req.method === 'POST') {
    const id = parseInt(restartMatch[1], 10);
    if (!sleeper) { json(503, { error: 'sleep not available' }); return true; }
    readBody().then(async () => {
      const r = await sleeper.restart(id);
      if (r.ok) json(200, r);
      else json(409, { error: r.error, sleep: sleeper.stateOf(id) });
    });
    return true;
  }
  // POST /api/sessions/:id/relaunch {model?, addSettings?, removeSettings?} — down and back up on the same conversation
  // with edited launch flags (ttym agent relaunch). 409 with {error, rolledBack} when it could not.
  const relaunchMatch = path.match(/^\/api\/sessions\/(\d+)\/relaunch$/);
  if (relaunchMatch && req.method === 'POST') {
    const id = parseInt(relaunchMatch[1], 10);
    if (!sleeper) { json(503, { error: 'sleep not available' }); return true; }
    readBody().then(async (raw) => {
      let b: any = {};
      try { b = raw ? JSON.parse(raw) : {}; } catch { json(400, { error: 'bad json' }); return; }
      const str = (v: unknown) => (typeof v === 'string' && v.trim() && !/[\s\0]/.test(v) ? v : undefined);
      const edit = { model: str(b.model), addSettings: str(b.addSettings),
        removeSettings: Array.isArray(b.removeSettings) ? b.removeSettings.map(str).filter(Boolean) as string[] : undefined };
      if (!edit.model && !edit.addSettings && !edit.removeSettings?.length) { json(400, { error: 'nothing to change' }); return; }
      const r = await sleeper.relaunch(id, edit);
      if (r.ok) json(200, r);
      else json(409, { ...r, sleep: sleeper.stateOf(id) });
    });
    return true;
  }
  // GET /api/agent-processes — every pane with an agent: pid when running, sleeping otherwise.
  if (path === '/api/agent-processes' && req.method === 'GET') {
    if (!sleeper) { json(200, { agents: [] }); return true; }
    sleeper.agents().then((agents) => json(200, { agents }));
    return true;
  }
  if (path === '/api/agent-sleep' && req.method === 'GET') {
    if (!sleeper) { json(200, { sleeping: [], reclaimedBytes: 0, afterMs: 0 }); return true; }
    sleeper.status().then((st) => json(200, st));
    return true;
  }

  const sendMatch = path.match(/^\/api\/sessions\/(\d+)\/send$/);
  if (sendMatch && req.method === 'POST') {
    const id = parseInt(sendMatch[1], 10);
    readBody().then((body) => {
      const session = manager.get(id);
      if (!session || session.isDead) { json(404, { error: 'not found' }); return; }
      let data: unknown, submit: unknown;
      try { ({ data, submit } = JSON.parse(body)); } catch { json(400, { error: 'invalid body' }); return; }
      if (typeof data !== 'string') { json(400, { error: 'data must be string' }); return; }
      if (submit === undefined) {
        session.write(Buffer.from(data));
        log(`HTTP SEND session=${id} len=${data.length}`);
        json(200, { ok: true });
        return;
      }
      // submit: type the text, then Enter — the way await does (submit.ts). auto: CR to an agent, LF to a shell.
      // none: type the text in pieces, no Enter — the web composer handing its draft to the agent's own input.
      if (submit !== 'auto' && submit !== 'cr' && submit !== 'lf' && submit !== 'none') { json(400, { error: 'submit must be auto, cr, lf or none' }); return; }
      void manager.getMeta(id).catch(() => ({})).then(async (meta) => {
        const agent = await submitAgentOf(session, meta as Record<string, unknown>, tracker);
        const how = submit === 'auto' ? (agent ? 'cr' : 'lf') : submit as 'cr' | 'lf' | 'none';
        const sleeping = Boolean(sleeper?.stateOf(id));
        const refused = how === 'cr' ? refusedFor(tracker, id, sleeping) : null;
        if (refused) { json(409, { error: refused, waiting: tracker?.view(id).waiting ?? null }); return; }
        const sentAt = Date.now();
        const typed = await typeAndSubmit(session, data as string, { submit: how, agent, blind: sleeping,
          ...(agent && how === 'cr' ? deliverChecks(tracker, id, data as string, sentAt) : {}) });
        log(`HTTP SEND session=${id} len=${(data as string).length} submit=${how}${typed.waitedMs ? ` waited=${typed.waitedMs}ms` : ''}${typed.retried ? ' retried' : ''}${typed.submitted === false ? ' stuck' : ''}`);
        json(200, { ok: true, submit: how, ...typed });
      });
    });
    return true;
  }

  // GET /api/sessions/:id/composer[?force=1] — what the reader's web composer offers for this pane's Claude:
  // its / commands and @agent- names, asked of Claude itself in the folder it runs in (composer.ts).
  // GET /api/sessions/:id/composer/files?q= — files for @, from that folder.
  const composerMatch = path.match(/^\/api\/sessions\/(\d+)\/composer(\/files)?$/);
  if (composerMatch && req.method === 'GET') {
    const id = parseInt(composerMatch[1]!, 10);
    const session = manager.get(id);
    if (!session || session.isDead) { json(404, { error: 'not found' }); return true; }
    void (async () => {
      const procs = await psProcessesCached(500).catch(() => null);
      const agent = procs ? findAgentProcess(procs, session.childPid) : null;
      if (!agent || agent.kind !== 'claude') { json(409, { error: 'no claude in this pane' }); return; }
      const cwd = await claudeCwd(agent.pid);
      if (!cwd) { json(500, { error: 'cwd unknown' }); return; }
      if (composerMatch[2]) { json(200, { cwd, files: await composerFiles(cwd, url.searchParams.get('q') ?? '') }); return; }
      const catalog = await composerCatalog(cwd, { force: url.searchParams.get('force') === '1' });
      log(`COMPOSER catalog session=${id} cwd=${cwd} commands=${catalog.commands.length} agents=${catalog.agents.length} sdk=${catalog.sources.sdk} menu=${catalog.sources.menu} ms=${catalog.ms}`);
      json(200, catalog);
    })().catch((e) => { if (!res.headersSent) json(500, { error: String((e as Error)?.message ?? e) }); });
    return true;
  }

  // GET /api/sessions/:id/commands — the command index (OSC 133/633).
  // 쉘 통합이 없는 세션은 빈 목록이 정상이다 — 신호가 안 오면 안 쌓일 뿐.
  const commandsMatch = path.match(/^\/api\/sessions\/(\d+)\/commands$/);
  if (commandsMatch && req.method === 'GET') {
    const id = parseInt(commandsMatch[1], 10);
    const session = manager.get(id);
    if (!session || session.isDead) { json(404, { error: 'not found' }); return true; }
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Math.min(parseInt(limitRaw, 10), 500) : 50;
    json(200, {
      integration: session.commands.signalsSeen,
      total: session.commands.total,
      commands: session.commands.list(limit),
    });
    return true;
  }

  // GET /api/sessions/:id/commands/:n/output — 그 명령의 출력 구간만 절취.
  // 출력 바이트의 수명은 ring이 정한다 — 밀려났으면 truncated로 정직하게.
  const cmdOutputMatch = path.match(/^\/api\/sessions\/(\d+)\/commands\/(\d+|last)\/output$/);
  if (cmdOutputMatch && req.method === 'GET') {
    const id = parseInt(cmdOutputMatch[1], 10);
    const session = manager.get(id);
    if (!session || session.isDead) { json(404, { error: 'not found' }); return true; }
    const record = cmdOutputMatch[2] === 'last'
      ? session.commands.list(1)[0]
      : session.commands.get(parseInt(cmdOutputMatch[2], 10));
    if (!record) { json(404, { error: 'no such command' }); return true; }
    const endSeq = record.endSeq ?? session.lastSeq + 1; // 진행 중이면 현재까지
    const { data, truncated } = session.ring.slice(record.startSeq, endSeq);
    json(200, {
      n: record.n, cmdline: record.cmdline, exitCode: record.exitCode,
      running: record.endedAt === null, truncated,
      output: data.toString('utf8'),
    });
    return true;
  }

  // POST /api/sessions/:id/commands — 명령 실행 + 완료 blocking 대기 (shell-await).
  // 쉘 통합 신호가 없는 세션은 완료를 알 길이 없으므로 409로 거절한다.
  if (commandsMatch && req.method === 'POST') {
    const id = parseInt(commandsMatch[1], 10);
    readBody().then(async (body) => {
      const session = manager.get(id);
      if (!session || session.isDead) { json(404, { error: 'not found' }); return; }
      if (!session.commands.signalsSeen) {
        json(409, { error: 'no shell integration signals from this session' });
        return;
      }
      let command: string; let timeoutMs: number;
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed.command !== 'string' || !parsed.command.trim()) throw new Error('bad');
        command = parsed.command.replace(/[\r\n]+$/, '');
        timeoutMs = Number.isFinite(parsed.timeoutMs) ? Math.min(parsed.timeoutMs, 600_000) : 120_000;
      } catch {
        json(400, { error: 'body must be {command, timeoutMs?}' });
        return;
      }
      const afterN = session.commands.total;
      session.write(Buffer.from(command + '\n'));
      log(`HTTP CMD-RUN session=${id} len=${command.length}`);
      const record = await session.commands.waitForClose(afterN, timeoutMs);
      if (!record) {
        json(200, { completed: false, command: null, output: null, truncated: false });
        return;
      }
      const { data, truncated } = session.ring.slice(record.startSeq, record.endSeq ?? session.lastSeq + 1);
      json(200, { completed: true, command: record, truncated, output: data.toString('utf8') });
    });
    return true;
  }

  // GET /api/sessions/:id/screen — read current screen
  const screenMatch = path.match(/^\/api\/sessions\/(\d+)\/screen$/);
  if (screenMatch && req.method === 'GET') {
    const id = parseInt(screenMatch[1], 10);
    const session = manager.get(id);
    if (!session || session.isDead) { json(404, { error: 'not found' }); return true; }
    // A sleeping agent's pane reports the agent's last screen, as the viewers see it.
    const frozen = session.frozenView();
    const sleepInfo = sleeper?.stateOf(id) ? { sleep: sleeper.stateOf(id) } : null;
    // ?format=text — 화면에 보이는 행 그대로의 평문. ANSI를 정규식으로 벗기면 공백이 커서 이동으로
    // 인코딩된 곳이 붙어 버린다(스크립트 쓰는 쪽이 겪음). 터미널 버퍼에서 행을 읽는다.
    if (url.searchParams.get('format') === 'text') {
      const text = frozen ? renderText(frozen.snapshot, Math.max(session.cols, 500), session.rows) : Promise.resolve(session.screenText());
      text.then((screen) => json(200, { screen, format: 'text', ...sleepInfo })).catch(() => json(500, { error: 'render failed' }));
      return true;
    }
    // ?format=tail&rows=N — 아래 N줄을 색과 함께(ScreenTail). 읽기만 하므로 터미널 크기·입력에 영향이 없다.
    if (url.searchParams.get('format') === 'tail') {
      const max = Math.min(50, Math.max(1, parseInt(url.searchParams.get('rows') ?? '', 10) || 12));
      const tail = frozen ? renderTail(frozen.snapshot, Math.max(session.cols, 500), session.rows, max) : Promise.resolve({ rows: session.screenTail(max), cursor: session.tailCursor(max) });
      tail.then((t) => json(200, { format: 'tail', cols: session.cols, rows: t.rows, cursor: t.cursor, ...sleepInfo })).catch(() => json(500, { error: 'render failed' }));
      return true;
    }
    json(200, { screen: frozen ? frozen.snapshot : session.snapshot(), ...sleepInfo });
    return true;
  }

  // GET /api/sessions/:id/transcript?after=N&key=K — the session's conversation, for reader mode.
  // `after`/`key` are the previous answer's `next`/`key`; leave them out on the first ask. `before` (with `key`)
  // asks for the lines ahead of an offset instead, the page of history above what is shown. Reading
  // a transcript changes nothing, so like /screen it is safe to poll. Parsing lives in reader/.
  const transcriptMatch = path.match(/^\/api\/sessions\/(\d+)\/transcript$/);
  if (transcriptMatch && req.method === 'GET') {
    const id = parseInt(transcriptMatch[1], 10);
    if (!manager.get(id)) { json(404, { error: 'not found' }); return true; }
    const afterRaw = url.searchParams.get('after');
    const after = afterRaw !== null && /^\d+$/.test(afterRaw) ? parseInt(afterRaw, 10) : null;
    const key = url.searchParams.get('key');
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw !== null && /^\d+$/.test(beforeRaw) ? parseInt(beforeRaw, 10) : null;
    manager.getMeta(id)
      .then((meta) => readerFeed(meta, { after, key, before }, { pid: manager.get(id)?.childPid || undefined }))
      .then((feed) => json(200, feed))
      .catch((e) => { log(`HTTP TRANSCRIPT session=${id} failed: ${String((e as Error).message ?? e)}`); json(500, { error: 'transcript read failed' }); });
    return true;
  }

  // GET /api/sessions/:id/runtime — the server-owned view, assembled rather
  // than stored: terminal geometry from the session, process state from the
  // holder, the agent mapping from runtime meta, and the in-flight interaction.
  const runtimeMatch = path.match(/^\/api\/sessions\/(\d+)\/runtime$/);
  if (runtimeMatch && req.method === 'GET') {
    const id = parseInt(runtimeMatch[1], 10);
    const session = manager.get(id);
    if (!session) { json(404, { error: 'not found' }); return true; }
    manager.getMeta(id).then((meta) => {
      const tv = tracker?.view(id);
      const agentKind = tv ? tv.kind : agentKindOf(meta);
      json(200, {
        terminal: {
          cols: session.cols,
          rows: session.rows,
          lastSeq: session.ring.nextSeq - 1,
          appliedOffset: session.appliedOffset,
          generation: session.generation,
          recoveryGap: session.recoveryGap,
          integrity: session.integrity,
        },
        process: {
          pid: session.childPid,
          state: session.isDead ? (session.evicted ? 'evicted' : 'dead') : 'running',
          exitCode: session.exitCode,
        },
        agent: {
          kind: agentKind,
          externalSessionId: tv ? (tv.agent?.sessionId ?? null) : (meta.claudeSessionId ?? meta.codexSessionId ?? null),
          active: tv ? tv.active : agentIsActive(meta),
          ...(tv ? { phase: tv.agent?.phase ?? null, waiting: tv.waiting } : {}),
          activeInteractionId: interactions.pending(id)?.id ?? null,
        },
      });
    });
    return true;
  }

  // GET|PATCH /api/sessions/:id/annotations — the user-owned half of meta.
  // Same store underneath; the split is in what each surface will accept.
  const annotationsMatch = path.match(/^\/api\/sessions\/(\d+)\/annotations$/);
  if (annotationsMatch) {
    const id = parseInt(annotationsMatch[1], 10);
    if (!manager.get(id)) { json(404, { error: 'not found' }); return true; }

    if (req.method === 'GET') {
      manager.getMeta(id).then((meta) => {
        const annotations: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(meta)) {
          if (!isRuntimeMetaKey(key)) annotations[key] = value;
        }
        json(200, annotations);
      });
      return true;
    }

    if (req.method === 'PATCH') {
      readBody().then(async (body) => {
        try {
          const patch = JSON.parse(body);
          if (typeof patch !== 'object' || patch === null) { json(400, { error: 'body must be object' }); return; }
          const owned = runtimeMetaKeys(patch);
          if (owned.length > 0) {
            json(400, { error: `runtime keys are server-owned: ${owned.join(', ')}` });
            return;
          }
          const merged = await manager.setMeta(id, patch);
          const annotations: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(merged)) {
            if (!isRuntimeMetaKey(key)) annotations[key] = value;
          }
          json(200, annotations);
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // GET /api/sessions/:id/meta
  // GET /api/sessions/:id/agent — the pane's agent conversation and the flags it runs with (ttym agent fork)
  const agentMatch = path.match(/^\/api\/sessions\/(\d+)\/agent$/);
  if (agentMatch && req.method === 'GET') {
    const id = parseInt(agentMatch[1], 10);
    if (!manager.get(id)) { json(404, { error: 'not found' }); return true; }
    (sleeper ? sleeper.describeAgent(id) : Promise.resolve(null))
      .then((agent) => (agent ? json(200, agent) : json(404, { error: 'no agent conversation in this pane' })))
      .catch((e) => json(500, { error: String((e as Error).message) }));
    return true;
  }

  const metaMatch = path.match(/^\/api\/sessions\/(\d+)\/meta$/);
  if (metaMatch) {
    const id = parseInt(metaMatch[1], 10);

    if (req.method === 'GET') {
      manager.getMeta(id).then((meta) => json(200, meta));
      return true;
    }

    // PATCH /api/sessions/:id/meta — merge key-value pairs
    if (req.method === 'PATCH') {
      readBody().then(async (body) => {
        try {
          const patch = JSON.parse(body);
          if (typeof patch !== 'object' || patch === null) { json(400, { error: 'body must be object' }); return; }
          // Protocol and agent state is server-owned. Writing it through the
          // public surface is how an await used to be stalled from outside;
          // hooks go through the internal agent endpoint instead.
          const owned = runtimeMetaKeys(patch);
          if (owned.length > 0) {
            log(`META session=${id} rejected runtime keys=${owned.join(',')}`);
            json(400, { error: `runtime keys are server-owned: ${owned.join(', ')}` });
            return;
          }
          const merged = await manager.setMeta(id, patch);
          log(`META session=${id} keys=${Object.keys(patch).join(',')}`);
          json(200, merged);
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // POST /api/sessions/:id/resize
  const resizeMatch = path.match(/^\/api\/sessions\/(\d+)\/resize$/);
  if (resizeMatch && req.method === 'POST') {
    const id = parseInt(resizeMatch[1], 10);
    readBody().then((body) => {
      const session = manager.get(id);
      if (!session || session.isDead) { json(404, { error: 'not found' }); return; }
      try {
        const { cols, rows } = JSON.parse(body);
        if (cols > 0 && rows > 0) session.ownerResize(cols, rows);
        json(200, { ok: true });
      } catch {
        json(400, { error: 'invalid body' });
      }
    });
    return true;
  }

  // GET /api/agent-states — 모든 라이브 세션의 {kind, active} 한 판.
  // 실측에서 창 10개 × 27세션의 60초 안전망 스윕이 분당 270커넥션을 만들었다
  // (server는 단명 CLI 소켓 누수 때문에 Connection: close가 계약이다 — 8c3cb6c).
  // 요청 수를 줄이는 게 옳은 방향이지, keep-alive를 되살리는 게 아니다.
  if (path === '/api/agent-states' && req.method === 'GET' && tracker) {
    json(200, Object.fromEntries(manager.list().map((info) => [info.id, agentPushOf(tracker.view(info.id), sleeper?.stateOf(info.id) ?? null)])));
    return true;
  }
  if (path === '/api/agent-states' && req.method === 'GET') {
    const sessions = manager.list();
    // Antigravity leaves nothing in meta, and Codex's hooks may name another pane (see reader/codex.ts), so a pane running either is
    // found as a process (what runs now outranks what meta remembers).
    listProcesses().then((procs) => Promise.all(sessions.map(async (info) => {
      const meta = await manager.getMeta(info.id);
      const shell = manager.get(info.id)?.childPid;
      const running = shell ? findAgentProcess(procs, shell)?.kind : undefined;
      const kind = shell && findAgyIn(procs, shell) ? 'agy' as const : shell && findCodexIn(procs, shell) ? 'codex' as const
        : running === 'claude' ? 'claude-code' as const : running === 'codex' ? 'codex' as const : agentKindOf(meta);
      return [info.id, { kind, active: kind === 'agy' ? false : agentIsActive(meta), sleep: sleeper?.stateOf(info.id) ?? null, waiting: waitingOf(info.id, meta), interrupted: interruptedOf(meta) }] as const;
    }))).then((entries) => {
      json(200, Object.fromEntries(entries));
    }).catch(() => json(500, { error: 'assembly failed' }));
    return true;
  }

  // GET /api/map — 작업 지도 한 판을 서버가 조립해서 준다: 살아있는 세션마다
  // AI 요약(meta.mapSummary, user-owned 절반)과 신선도, workspace마다 배치(map).
  // 신선도는 seq에 정직하다: atSeq 이후 링이 전진했으면 stale — 낡음을 숨기지 않는다.
  if (path === '/api/map' && req.method === 'GET') {
    const sessions = manager.list();
    Promise.all(sessions.map(async (info) => {
      const meta = await manager.getMeta(info.id);
      const raw = meta.mapSummary;
      const summary = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
      const atSeq = summary && typeof summary.atSeq === 'number' ? summary.atSeq : null;
      return {
        id: info.id,
        cmd: info.cmd,
        createdAt: info.createdAt,
        lastSeq: info.lastSeq,
        agentKind: agentKindOf(meta),
        agentActive: agentIsActive(meta),
        agentActiveAt: typeof meta.agentActiveAt === 'number' ? meta.agentActiveAt : null,
        summary,
        stale: atSeq === null || info.lastSeq > atSeq,
      };
    })).then((rows) => {
      json(200, { generatedAt: Date.now(), workspaces: workspaceStore.list(), streams: workspaceStore.listStreams(), sessions: rows });
    }).catch(() => json(500, { error: 'map assembly failed' }));
    return true;
  }

  // GET|PUT /api/map/prompt — 요약기 지시문. 파일(map-prompt.txt)이 있으면
  // 그것, 없으면 내장 기본값. 빈 문자열 PUT = 리셋. 단일 원천은 서버다 —
  // CLI도 여기서 받아 쓰므로 사본이 두 벌 생기지 않는다.
  if (path === '/api/map/prompt') {
    if (req.method === 'GET') {
      readMapPrompt().then((r) => json(200, r));
      return true;
    }
    if (req.method === 'PUT') {
      readBody().then(async (body) => {
        try {
          const { prompt } = JSON.parse(body);
          if (typeof prompt !== 'string') { json(400, { error: 'prompt must be string' }); return; }
          json(200, await writeMapPrompt(prompt));
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // POST /api/map/refresh — 웹의 "지금 정리" 버튼. 요약 로직을 서버에 복제하지
  // 않고 동봉된 CLI를 스폰한다 — 로직의 단일 원천은 CLI 하나로 유지된다.
  // note는 일회성 지시로 지시문 뒤에 붙는다(저장 안 됨).
  if (path === '/api/map/refresh' && req.method === 'POST') {
    // single-flight: 요약은 브라우저가 떠나도 서버에서 완주한다. 그 사이 새
    // 페이지가 또 누르면 모델 호출이 이중으로 나가므로 하나만 허용한다.
    if (mapRefreshInFlight) { json(409, { error: 'refresh already running' }); return true; }
    mapRefreshInFlight = true;
    readBody().then((body) => {
      let note = '';
      let organize = false;
      let plan = false;
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed && typeof parsed === 'object' && typeof parsed.note === 'string') note = parsed.note;
        else if (parsed && typeof parsed === 'object' && parsed.note !== undefined) { json(400, { error: 'note must be string' }); return; }
        if (parsed && typeof parsed === 'object' && parsed.organize === true) organize = true;
        if (parsed && typeof parsed === 'object' && parsed.plan === true) plan = true;
      } catch { json(400, { error: 'invalid body' }); return; }
      const cliPath = resolve(SERVER_DIR, 'ttym');
      const port = req.socket.localPort ?? 7690;
      const cliArgs = [cliPath, 'map', 'refresh', '--json', '--port', String(port), ...(organize ? ['--organize'] : []), ...(plan ? ['--plan'] : []), ...(note.trim() ? ['--note', note.trim()] : [])];
      // launchd가 띄운 서버는 최소 PATH라 claude 바이너리를 못 찾는다 — map 백엔드가
      // `claude -p`일 때 이 버튼이 spawn ENOENT로 죽었다. 아래 map 타이머와 같은 보정.
      const execPath = [process.env.PATH, `${process.env.HOME}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin']
        .filter(Boolean).join(':');
      execFile(process.execPath, cliArgs, { timeout: 200_000, env: { ...process.env, PATH: execPath } }, (error, stdout, stderr) => {
        mapRefreshInFlight = false;
        if (error) { json(502, { error: (stderr || error.message).trim().slice(0, 300) }); return; }
        try { json(200, JSON.parse(stdout)); } catch { json(200, { output: stdout.trim().slice(0, 300) }); }
      });
    }).catch(() => { mapRefreshInFlight = false; });
    return true;
  }

  // GET|POST /api/map/api-key — 요약기 API 키는 write-only다. config는 모든
  // 클라이언트에 서빙되므로 절대 싣지 않고, 파일(0600)로만 산다. GET은 존재
  // 여부만 답한다 — 키가 이 API로 되돌아 나가는 일은 없다.
  if (path === '/api/map/api-key') {
    const keyPath = resolve(getHomeDir(), 'map-api-key');
    if (req.method === 'GET') {
      let set = false;
      try { set = readFileSyncFs(keyPath, 'utf8').trim().length > 0; } catch {}
      json(200, { set });
      return true;
    }
    if (req.method === 'POST') {
      readBody().then((body) => {
        try {
          const { key } = JSON.parse(body);
          if (typeof key !== 'string') { json(400, { error: 'key must be string' }); return; }
          if (!key.trim()) {
            try { unlinkSync(keyPath); } catch {}
            json(200, { set: false });
            return;
          }
          writeFileSyncFs(keyPath, key.trim() + '\n', { mode: 0o600 });
          chmodSync(keyPath, 0o600);
          json(200, { set: true });
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // GET /api/search?q=…&mode=lex|ai — 질의 한 줄로 세션 찾기(웹 Cmd+K, `ttym search`).
  // lex는 이 머신 안에서 글자 겹침만, ai는 decisions 모델에 세션별로 묻는다(키가 있을 때만). 설정은 search-*.
  if (path === '/api/search' && req.method === 'GET' && search) {
    const q = (url.searchParams.get('q') ?? '').slice(0, 300);
    const run = url.searchParams.get('mode') === 'lex' ? search.searchLex(q) : search.searchAi(q);
    run.then((r) => json(200, r)).catch((e) => { log(`HTTP SEARCH failed: ${String((e as Error).message ?? e)}`); json(500, { error: 'search failed' }); });
    return true;
  }

  // GET|POST /api/search/api-key — map/api-key와 같은 규칙: write-only, 파일(0600)로만 산다.
  if (path === '/api/search/api-key' && search) {
    if (req.method === 'GET') { search.keyState().then((r) => json(200, r)); return true; }
    if (req.method === 'POST') {
      readBody().then(async (body) => {
        try {
          const { key } = JSON.parse(body);
          if (typeof key !== 'string') { json(400, { error: 'key must be string' }); return; }
          await search.setKey(key);
          json(200, await search.keyState());
        } catch { json(400, { error: 'invalid body' }); }
      });
      return true;
    }
  }

  // GET|POST /api/custom-css — 사용자 스타일시트(~/.ttym/custom.css)의 편집 창구.
  // 파일이 진실이고 설정 UI는 편집기일 뿐이다: 에디터로 직접 고쳐도 똑같이 산다.
  // config에 담지 않는 이유는 포맷이다 — config는 한 줄 `key = value`라 여러 줄
  // CSS가 들어갈 자리가 없다.
  if (path === '/api/custom-css') {
    const cssPath = resolve(getHomeDir(), 'custom.css');
    if (req.method === 'GET') {
      let css = '';
      try { css = readFileSyncFs(cssPath, 'utf8'); } catch {}
      json(200, { css });
      return true;
    }
    if (req.method === 'POST') {
      readBody().then((body) => {
        try {
          const { css } = JSON.parse(body);
          if (typeof css !== 'string') { json(400, { error: 'css must be string' }); return; }
          if (!css.trim()) {
            try { unlinkSync(cssPath); } catch {}
            json(200, { css: '' });
            return;
          }
          writeFileSyncFs(cssPath, css.endsWith('\n') ? css : css + '\n');
          json(200, { css });
        } catch {
          json(400, { error: 'invalid body' });
        }
      });
      return true;
    }
  }

  // GET /custom.css — <link>가 무는 자리. 없으면 빈 시트를 준다: 404를 주면
  // 콘솔에 매번 에러가 찍히는데, "커스텀 CSS 없음"은 오류가 아니라 기본 상태다.
  if (path === '/custom.css' && req.method === 'GET') {
    let css = '';
    try { css = readFileSyncFs(resolve(getHomeDir(), 'custom.css'), 'utf8'); } catch {}
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      // 저장 직후 새로고침이 옛 시트를 보면 "안 먹는다"로 읽힌다.
      'Cache-Control': 'no-cache',
    });
    res.end(css);
    return true;
  }

  // ───── Workspace API ─────

  // GET /api/workspaces
  // 멤버마다 세션이 살아 있는지 싣는다. 끝난 세션의 멤버는 일부러 남긴다 — 화면이 그 자리에
  // restart/close를 띄운다 — 그래서 밖에서 쓰는 쪽은 목록만 보고는 죽은 멤버를 가릴 수 없었다.
  const withStatus = (ws: ReturnType<typeof workspaceStore.get>) => ws && ({
    ...ws,
    members: ws.members.map((m) => {
      const session = manager.get(m.sessionId);
      return { ...m, status: !session ? 'gone' : session.isDead ? 'exited' : 'running' };
    }),
  });
  if (path === '/api/workspaces' && req.method === 'GET') {
    json(200, workspaceStore.list().map((ws) => withStatus(ws)));
    return true;
  }

  // PATCH /api/workspaces/order — 탭 재배치. 전체 순열, 집합 불일치는 409.
  if (path === '/api/workspaces/order' && req.method === 'PATCH') {
    readBody().then((body) => {
      try {
        const { ids } = JSON.parse(body);
        if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) {
          json(400, { error: 'body must be {ids: string[]}' }); return;
        }
        if (!workspaceStore.reorder(ids)) {
          json(409, { error: 'ids do not match the current workspace set' }); return;
        }
        json(200, { ok: true });
      } catch {
        json(400, { error: 'invalid body' });
      }
    });
    return true;
  }

  // ───── Streams: 이름 목록. 진실은 workspace.map.stream, 여기는 순서와 빈 stream ─────

  // GET /api/streams
  if (path === '/api/streams' && req.method === 'GET') {
    json(200, { streams: workspaceStore.listStreams() });
    return true;
  }

  // POST /api/streams {name} — 빈 stream 만들기
  if (path === '/api/streams' && req.method === 'POST') {
    readBody().then((body) => {
      try {
        const { name } = JSON.parse(body);
        if (typeof name !== 'string' || !name.trim()) { json(400, { error: 'body must be {name: string}' }); return; }
        if (!workspaceStore.addStream(name)) { json(409, { error: `stream already exists: ${name.trim()}` }); return; }
        log(`STREAM ADD name=${name.trim()}`);
        json(201, { streams: workspaceStore.listStreams() });
      } catch { json(400, { error: 'invalid body' }); }
    });
    return true;
  }

  // PATCH /api/streams/order {streams: string[]} — 전체 순열, 집합 불일치는 409
  if (path === '/api/streams/order' && req.method === 'PATCH') {
    readBody().then((body) => {
      try {
        const { streams } = JSON.parse(body);
        if (!Array.isArray(streams) || !streams.every((x) => typeof x === 'string')) { json(400, { error: 'body must be {streams: string[]}' }); return; }
        if (!workspaceStore.reorderStreams(streams)) { json(409, { error: 'streams do not match the current set' }); return; }
        json(200, { streams: workspaceStore.listStreams() });
      } catch { json(400, { error: 'invalid body' }); }
    });
    return true;
  }

  // POST /api/streams/rename {from, to} — to가 있으면 합치기
  if (path === '/api/streams/rename' && req.method === 'POST') {
    readBody().then((body) => {
      try {
        const { from, to } = JSON.parse(body);
        if (typeof from !== 'string' || typeof to !== 'string') { json(400, { error: 'body must be {from, to}' }); return; }
        const r = workspaceStore.renameStream(from, to);
        if (!r.ok) { json(r.error.startsWith('unknown') ? 404 : 400, { error: r.error }); return; }
        log(`STREAM RENAME ${from} -> ${to} moved=${r.moved} merged=${r.merged}`);
        json(200, { ...r, streams: workspaceStore.listStreams() });
      } catch { json(400, { error: 'invalid body' }); }
    });
    return true;
  }

  // POST /api/streams/remove {name} — workspace는 미분류로
  if (path === '/api/streams/remove' && req.method === 'POST') {
    readBody().then((body) => {
      try {
        const { name } = JSON.parse(body);
        if (typeof name !== 'string') { json(400, { error: 'body must be {name}' }); return; }
        const r = workspaceStore.removeStream(name);
        if (!r.ok) { json(404, { error: r.error }); return; }
        log(`STREAM REMOVE name=${name} moved=${r.moved}`);
        json(200, { ...r, streams: workspaceStore.listStreams() });
      } catch { json(400, { error: 'invalid body' }); }
    });
    return true;
  }

  // POST /api/workspaces
  if (path === '/api/workspaces' && req.method === 'POST') {
    readBody().then((body) => {
      try {
        const { id, name, layout, members, map } = JSON.parse(body);
        if (!id || !name || !layout) { json(400, { error: 'id, name, layout required' }); return; }
        const ws = workspaceStore.create(id, name, layout, members || [], map && typeof map === 'object' ? map : undefined);
        log(`WORKSPACE CREATE id=${id} name=${name}`);
        json(201, ws);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'invalid body';
        const code = conflictCode(message);
        json(code ? 409 : 400, { error: message, ...(code ? { code } : null) });
      }
    });
    return true;
  }

  // PATCH /api/workspaces/:id
  const wsMatch = path.match(/^\/api\/workspaces\/([^/]+)$/);
  if (wsMatch) {
    const wsId = decodeURIComponent(wsMatch[1]);

    if (req.method === 'GET') {
      const ws = workspaceStore.get(wsId);
      if (!ws) { json(404, { error: 'not found' }); return true; }
      json(200, withStatus(ws));
      return true;
    }

    if (req.method === 'PATCH') {
      readBody().then((body) => {
        try {
          const patch = JSON.parse(body);
          const ws = workspaceStore.update(wsId, patch);
          if (!ws) { json(404, { error: 'not found' }); return; }
          log(`WORKSPACE UPDATE id=${wsId}`);
          json(200, ws);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'invalid body';
          const code = conflictCode(message);
        json(code ? 409 : 400, { error: message, ...(code ? { code } : null) });
        }
      });
      return true;
    }

    if (req.method === 'DELETE') {
      const deleted = workspaceStore.delete(wsId);
      log(`WORKSPACE DELETE id=${wsId} found=${deleted}`);
      json(200, { ok: true });
      return true;
    }
  }

  // POST /api/workspaces/:id/members/:sessionId/move { to } — 세션을 다른 워크스페이스로
  // (빈 to는 detach → standalone). PTY는 안 죽는다.
  const memberMoveMatch = path.match(/^\/api\/workspaces\/([^/]+)\/members\/(\d+)\/move$/);
  if (memberMoveMatch && req.method === 'POST') {
    const fromId = decodeURIComponent(memberMoveMatch[1]);
    const sessionId = parseInt(memberMoveMatch[2], 10);
    readBody().then((body) => {
      try {
        const { to } = JSON.parse(body || '{}');
        const r = workspaceStore.moveMember(fromId, sessionId, typeof to === 'string' ? to : undefined);
        if ('error' in r) { json(r.error.includes('not found') ? 404 : 400, { error: r.error }); return; }
        log(`WORKSPACE MEMBER MOVE session=${sessionId} from=${fromId} to=${to || 'standalone'}`);
        json(200, r);
      } catch { json(400, { error: 'invalid body' }); }
    });
    return true;
  }

  const memberMatch = path.match(/^\/api\/workspaces\/([^/]+)\/members\/(\d+)$/);
  if (memberMatch) {
    const wsId = decodeURIComponent(memberMatch[1]);
    const sessionId = parseInt(memberMatch[2], 10);

    if (req.method === 'PATCH') {
      readBody().then((body) => {
        try {
          const { name } = JSON.parse(body);
          if (!name || typeof name !== 'string') { json(400, { error: 'name required' }); return; }
          const ws = workspaceStore.renameMember(wsId, sessionId, name);
          if (!ws) { json(404, { error: 'not found' }); return; }
          log(`WORKSPACE MEMBER RENAME id=${wsId} session=${sessionId} name=${name}`);
          json(200, ws);
        } catch (error) {
          json(400, { error: error instanceof Error ? error.message : 'invalid body' });
        }
      });
      return true;
    }

    if (req.method === 'DELETE') {
      const ws = workspaceStore.removeMember(wsId, sessionId);
      if (!ws) { json(404, { error: 'not found' }); return true; }
      log(`WORKSPACE MEMBER REMOVE id=${wsId} session=${sessionId}`);
      json(200, ws);
      return true;
    }
  }

  const splitMatch = path.match(/^\/api\/workspaces\/([^/]+)\/split$/);
  if (splitMatch && req.method === 'POST') {
    const wsId = decodeURIComponent(splitMatch[1]);
    readBody().then(async (body) => {
      const workspace = workspaceStore.get(wsId);
      if (!workspace) { json(404, { error: 'not found' }); return; }
      try {
        const {
          targetSessionId,
          cmd,
          cols,
          rows,
          cwd,
          name,
          role,
          tags,
          direction,
        } = JSON.parse(body || '{}');
        const dir = ['right', 'left', 'down', 'up'].includes(direction) ? direction : 'right';

        const targetId = Number.isInteger(targetSessionId) ? Number(targetSessionId) : undefined;
        let resolvedCwd: string | undefined;
        if (typeof cwd === 'string' && cwd.trim()) {
          resolvedCwd = cwd;
        } else if (targetId !== undefined) {
          const meta = await manager.getMeta(targetId);
          resolvedCwd = typeof meta.cwd === 'string' && meta.cwd.trim() ? meta.cwd : undefined;
        }

        const created = await manager.create(
          Array.isArray(cmd) && cmd.length > 0 ? cmd : [DEFAULT_SHELL],
          Number.isInteger(cols) && cols > 0 ? cols : 80,
          Number.isInteger(rows) && rows > 0 ? rows : 24,
          resolvedCwd,
        );

        try {
          const ws = workspaceStore.splitRight(wsId, targetId, {
            sessionId: created.id,
            name: typeof name === 'string' && name.trim() ? name : `term-${created.id}`,
            role: typeof role === 'string' ? role : undefined,
            tags: Array.isArray(tags) ? tags : [],
          }, dir);
          if (!ws) {
            manager.destroy(created.id);
            json(404, { error: 'not found' });
            return;
          }
          log(`WORKSPACE SPLIT id=${wsId} target=${targetId ?? 'none'} session=${created.id}`);
          json(201, { workspace: ws, session: created.info() });
        } catch (error) {
          manager.destroy(created.id);
          json(400, { error: error instanceof Error ? error.message : 'split failed' });
        }
      } catch (error) {
        json(400, { error: error instanceof Error ? error.message : 'invalid body' });
      }
    });
    return true;
  }

  const membersCollectionMatch = path.match(/^\/api\/workspaces\/([^/]+)\/members$/);
  if (membersCollectionMatch && req.method === 'POST') {
    const wsId = decodeURIComponent(membersCollectionMatch[1]);
    readBody().then((body) => {
      try {
        const { sessionId, name, role, tags } = JSON.parse(body);
        if (!sessionId || !name) { json(400, { error: 'sessionId and name required' }); return; }
        const ws = workspaceStore.addMember(wsId, {
          sessionId: Number(sessionId),
          name,
          role,
          tags: Array.isArray(tags) ? tags : [],
        });
        if (!ws) { json(404, { error: 'not found' }); return; }
        log(`WORKSPACE MEMBER ADD id=${wsId} session=${sessionId} name=${name}`);
        json(201, ws);
      } catch (error) {
        // 충돌은 409와 기계가 읽는 code로 — 문구를 문자열 비교하던 쪽이 있었다.
        const message = error instanceof Error ? error.message : 'invalid body';
        const code = conflictCode(message);
        json(code ? 409 : 400, { error: message, ...(code ? { code } : null) });
      }
    });
    return true;
  }

  return false; // not handled
}

// ───── Main ─────

export async function createServer(port: number): Promise<TtymServer> {
  // 포트 선점 검사 — holder를 건드리기 전에. 다른 서버가 이미 살아있다면
  // 여기서 즉사해야 한다: 복구 경로가 lease 거절을 만나고 workspace 복원이
  // 같은 id로 사칭 holder를 소환하는 연쇄(2026-08-13 사고)의 원천 차단.
  // 아래 heldByOthers 가드가 안전벨트, 이건 문단속이다.
  await new Promise<void>((portFree, portTaken) => {
    const probe = createNetServer();
    probe.once('error', portTaken);
    probe.listen(port, process.env.TTYM_BIND || '127.0.0.1', () => probe.close(() => portFree()));
  });

  const manager = new SessionManager();
  const pressure = new MemoryPressure();

  // Load workspace store first so we know which session IDs deserve restore.
  // Sessions not referenced by any workspace remain on disk but stay dormant —
  // they can be revived later by adding them back to a workspace.
  const workspaceStore = new WorkspaceStore(manager.runtimeDir);
  await workspaceStore.load();
  const viewerStore = new ViewerStore(manager.runtimeDir);
  await viewerStore.load();
  const viewerService = new ViewerService(viewerStore);
  manager.setIdReferenced((id) =>
    viewerStore.get(id) !== null ||
    workspaceStore.list().some((ws) => ws.members.some((m) => m.sessionId === id)));
  const viewer = { store: viewerStore, service: viewerService };
  // Canvas directories are watched while their tab exists; a change names the files on the tab (one push).
  const canvasWatcher = new CanvasWatcher((key, files) => {
    const [sid, itemId] = key.split(':');
    viewerService.noteCanvasChange(Number(sid), itemId!, files);
  });
  const reconcileCanvases = () => {
    const wanted = new Map<string, string>();
    for (const sid of viewerStore.sessionIds()) {
      for (const item of viewerStore.get(sid)?.items ?? []) if (item.canvas && item.root) wanted.set(`${sid}:${item.id}`, item.root);
    }
    canvasWatcher.reconcile(wanted);
  };
  viewerStore.onChange(() => reconcileCanvases());
  reconcileCanvases();
  const markCleanExit = () => {
    try {
      const p = resolve(getHomeDir(), 'boot.json');
      const history = JSON.parse(readFileSyncFs(p, 'utf8')) as Array<{ startedAt: number; exitedAt?: number }>;
      if (history.length) history[history.length - 1].exitedAt = Date.now();
      writeFileSyncFs(p, JSON.stringify(history));
    } catch {}
  };
  const configStore = new ConfigStore(resolve(getHomeDir(), 'config'));
  await configStore.load();
  const interactions = new InteractionStore();
  const restoreAllowlist = new Set<number>();
  for (const ws of workspaceStore.list()) {
    for (const m of ws.members) restoreAllowlist.add(m.sessionId);
  }

  // safe-mode: KeepAlive 아래에서 복구 자체가 죽음의 원인이면(poison 세션)
  // 매 재기동이 같은 복구를 반복한다. 직전 부팅들이 전부 조기 사망이면
  // 이번 부팅은 세션 복구를 건너뛴다 — holder는 살아 있으니 데이터 손실은
  // 없고, API·로그로 수동 진단이 가능해진다.
  const bootLogPath = resolve(getHomeDir(), 'boot.json');
  let safeMode = false;
  try {
    const history = JSON.parse(readFileSyncFs(bootLogPath, 'utf8')) as Array<{ startedAt: number; exitedAt?: number }>;
    const recent = history.slice(-3);
    // "조기 사망" = 정상 종료 기록 없이, 다음 부팅(마지막은 지금)까지 30초 미만.
    // 30초인 이유: 수명 + 감독자의 재기동 스로틀(10초)이 간격에 합산되기 때문.
    safeMode = recent.length === 3 && recent.every((b, i) => {
      const next = history[history.length - 3 + i + 1];
      const gap = (next?.startedAt ?? Date.now()) - b.startedAt;
      return !b.exitedAt && gap < 30_000;
    });
  } catch {}
  try {
    mkdirSync(getHomeDir(), { recursive: true });
    let history: Array<{ startedAt: number; exitedAt?: number }> = [];
    try { history = JSON.parse(readFileSyncFs(bootLogPath, 'utf8')); } catch {}
    history.push({ startedAt: Date.now() });
    writeFileSyncFs(bootLogPath, JSON.stringify(history.slice(-10)));
  } catch {} // 브레드크럼이 부팅을 죽여선 안 된다
  bootSafeMode = safeMode;
  if (safeMode) {
    log('SAFE MODE: last 3 boots died within 10s — skipping session recovery (holders untouched)');
  }

  // The port is known before listen (0 only in tests); panes the boot re-spawns
  // must carry it, or their hooks address the wrong server.
  if (port > 0) manager.setExtraSessionEnv({ TTYM_PORT: String(port) });
  // 복원은 기다리지 않는다 — 다음 id와 자리표시만 잡고 바로 listen까지 간다. 아직 안 돌아온 세션으로 온
  // 요청은 manager.whenRecovered로 기다린다(아래 route·WS). 압박 중 재시작에서 이 기다림이 2분이었다.
  await manager.bootPrepare();
  manager.expectRecoveredHook(); // 아래 sleeper가 생기면 놓는다 — 그 전에 돌아온 세션도 재우기 상태부터
  const bootDone = manager.bootFinish(safeMode ? new Set<number>() : restoreAllowlist)
    .then(() => log(`BOOT recovered: ${manager.list().filter((s) => !s.recovering).length} sessions`))
    .catch((e) => log('BOOT recovery error', e));

  // Sweep the accumulation of dead sessions' files. Live sessions and every
  // workspace member are always kept; the rest gets a two-week grace before
  // it goes. TTYM_GC_DAYS=0 turns this off.
  const gcDays = Number.parseInt(process.env.TTYM_GC_DAYS ?? '14', 10);
  let gcTimer: NodeJS.Timeout | null = null;
  if (gcDays > 0) {
    const sweep = () => {
      const keep = new Set<number>(restoreAllowlist);
      for (const info of manager.list()) keep.add(info.id);
      for (const ws of workspaceStore.list()) for (const m of ws.members) keep.add(m.sessionId);
      sweepRuntimeDir(manager.runtimeDir, keep, gcDays * 24 * 60 * 60 * 1000)
        .then(({ removed }) => {
          if (removed.length > 0) console.log(`[gc] swept ${removed.length} orphaned files`);
        })
        .catch(() => {});
      const prunedViews = viewerStore.prune(keep);
      if (prunedViews > 0) console.log(`[gc] dropped viewer tabs of ${prunedViews} gone sessions`);
      sweepDropsDir(resolve(getHomeDir(), 'drops'), gcDays * 24 * 60 * 60 * 1000)
        .then(({ removed }) => {
          if (removed.length > 0) console.log(`[gc] swept ${removed.length} expired drops`);
        })
        .catch(() => {});
    };
    // 복원이 끝난 뒤에 — 그 전에는 아직 안 돌아온 세션의 파일을 '죽은 세션 것'으로 지울 수 있다.
    void bootDone.then(sweep);
    gcTimer = setInterval(sweep, 24 * 60 * 60 * 1000);
    gcTimer.unref();
  }

  // Agent Bus is optional and currently disabled in the bundled server path.
  const agentBus = null as { close?: () => void } | null;
  const fileBridge = null as { stop?: () => void } | null;
  const handleAgentRequest = null as ((req: IncomingMessage, res: ServerResponse) => boolean) | null;

  // Inject TTYM_BUS_URL into SessionManager for holder env
  manager.setBusUrl(`http://127.0.0.1:${port}/api`);

  // 기본은 loopback만 — 로컬 호출(CLI·훅·localhost UI)은 무인증이라 열린 인터페이스가 곧 원격 셸이다.
  // LAN 노출은 TTYM_BIND=0.0.0.0 (또는 특정 IP)로 부팅 시점에만 선택하고, 그 경로로 오는 요청은
  // remote/http.ts의 gate가 허용 호스트 + 로그인 쿠키를 요구한다.
  // config가 아닌 env인 이유: PATCH /api/config가 로컬에서 열려 있어, 파일에 두면 원격 스위치가 된다.
  const bindHost = process.env.TTYM_BIND || '127.0.0.1';
  const remote: RemoteContext = { store: new RemoteStore(resolve(getHomeDir(), 'remote.json')), bindHost, port, log };

  // Idle agents sleep; the first key wakes them. See agent-sleep.ts.
  let sleeper: AgentSleeper | null = null;

  // Embedding in other apps (docs/embedding.md, embed/).
  const embedConsumers = new ConsumerStore(resolve(getHomeDir(), 'embed-consumers.json'), log);
  const grants = new GrantStore(embedConsumers);
  const workspaceOf = workspaceOfFn(workspaceStore);
  const searchService = new SearchService({
    homeDir: getHomeDir(),
    config: () => configStore.get(),
    sessions: async () => Promise.all(manager.list().map(async (info) => {
      const raw = (await manager.getMeta(info.id)).mapSummary;
      const sm = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      return { id: info.id, lastSeq: info.lastSeq, title: typeof sm.title === 'string' ? sm.title : '', note: typeof sm.note === 'string' ? sm.note : '' };
    })),
    workspaces: () => workspaceStore.list().map((w) => ({ id: w.id, name: w.name, stream: w.map?.stream ?? null, members: w.members.map((m) => ({ sessionId: m.sessionId, name: m.name })) })),
    userTexts: async (id) => {
      const feed = await readerFeed(await manager.getMeta(id), { after: null, key: null }, { pid: manager.get(id)?.childPid || undefined });
      return userTextsOf(feed.updates);
    },
    log,
  });
  const embedDeps = { consumers: embedConsumers, grants, manager, workspaces: workspaceStore, webDist: DEMO_DIST_DIR, log };

  const httpServer = createHttpServer((req, res) => {
    const g = gate(req, res, remote);
    if (g === 'handled') return;
    if (g !== 'pass') {
      g.then((r) => { if (r === 'pass') route(req, res); })
        .catch((e) => { log('REMOTE gate error', e); if (!res.headersSent) { res.writeHead(500); res.end(); } });
      return;
    }
    route(req, res);
  });
  function route(req: IncomingMessage, res: ServerResponse) {
    // 재시작 직후 아직 복원 중인 세션으로 온 요청(send·screen·훅 등)은 그 세션이 돌아올 때까지 기다린다.
    const pendingId = /^\/api\/(?:internal\/)?sessions\/(\d+)(?:\/|$)/.exec((req.url || '/').split('?')[0]!)?.[1];
    if (pendingId && manager.isPending(Number(pendingId))) {
      void manager.whenRecovered(Number(pendingId)).then(() => routeNow(req, res));
      return;
    }
    routeNow(req, res);
  }
  function routeNow(req: IncomingMessage, res: ServerResponse) {
    if (handleAgentRequest && handleAgentRequest(req, res)) return;
    if (handleEmbedHttp(req, res, embedDeps)) return;
    // /view/<cap>/… before the SPA catch-all, which would otherwise answer with index.html.
    if (handleViewContent(req, res, (req.url || '/').split('?')[0]!, { store: viewerStore })) return;
    if (handleHttpApi(manager, workspaceStore, interactions, configStore, req, res, (id) => tracker.publish(id), broadcastConfig, viewer, sleeper ?? undefined, searchService, tracker, settleTurn)) return;
    if (handleDemoApp(req, res)) return;
    res.writeHead(404);
    res.end('not found');
  }
  // Two sockets on one server: /ws (the app, CLI) and /embed/v1/ws (grant connections).
  // One WebSocketServer routing by path — two servers each claiming the upgrade
  // event would abort each other's handshakes.
  const wss = new WebSocketServer({
    server: httpServer,
    verifyClient: (info, done) => {
      const pathname = (info.req.url || '/').split('?')[0];
      if (pathname === EMBED_WS_PATH) {
        // Browsers always send Origin on a WebSocket. Which consumer it is comes with
        // the grant in the first frame; here it only has to be one of theirs.
        const origin = info.req.headers.origin;
        if (typeof origin !== 'string' || !embedConsumers.allOrigins().includes(origin)) {
          log(`EMBED refuse ws origin=${origin ?? '(none)'}`);
          done(false, 403, 'origin not registered');
          return;
        }
        done(true);
        return;
      }
      if (pathname !== '/ws') { done(false, 404, 'not found'); return; }
      gateUpgrade(info.req, remote).then(
        (refused) => { if (refused) done(false, refused[0], refused[1]); else done(true); },
        () => done(false, 500, 'gate error'),
      );
    },
  });

  /** Grant connections: the grant, the Origin they opened with, and how to drop sessions the grant stopped reaching. */
  interface EmbedConn { grant: Grant | null; origin: string; revalidate: () => void }
  const embedConns = new Map<WebSocket, EmbedConn>();

  /**
   * Every server push goes through here. App connections get the event as is;
   * grant connections get what filterOutbound lets through (embed/authorize.ts).
   */
  function sendPush(cmd: number, event: unknown) {
    let plain: Uint8Array | null = null;
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const embed = embedConns.get(client);
      let frame: Uint8Array;
      if (embed) {
        if (!embed.grant) continue;
        const narrowed = filterOutbound(embed.grant.access, cmd, event);
        if (narrowed === null) continue;
        frame = encode(0, cmd, jsonPayload(narrowed));
      } else {
        frame = plain ??= encode(0, cmd, jsonPayload(event));
      }
      try { client.send(frame); } catch {}
    }
  }

  const grantSweep = setInterval(() => grants.sweep(), 3_000);
  grantSweep.unref();
  grants.onEnd((grant, why) => {
    for (const [client, conn] of embedConns) {
      if (conn.grant?.id !== grant.id) continue;
      log(`EMBED close grant=${grant.id} ${why}`);
      try { client.close(4401, `grant ${why}`); } catch {}
    }
  });

  // Keepalive. A viewer whose tab is hidden sends PAUSE_VIEW, so its socket
  // carries zero bytes — and a proxy in front of us (Cloudflare tunnel, measured)
  // drops idle WebSockets at ~125s. That drop is what made "switch tabs, come
  // back" a reconnect + full snapshot. RFC 6455 ping frames keep the path warm;
  // browsers pong automatically, so nothing changes on the wire protocol.
  //
  // Server-sent, not client-sent: a background tab's timers are throttled to
  // once a minute or worse, which is exactly when the keepalive must not slip.
  // It also runs outside the batcher — a paused viewer must still be pinged.
  const alive = new WeakMap<WebSocket, boolean>();
  // Event-loop health, one line per window only when it went bad. A blocked
  // loop is what the browser sees as "infinite loading"; without this line the
  // only way to spot it was sampling the process by hand (09-27: 80% CPU in an
  // O(n) Array.shift, invisible in every log).
  pressure.onChange((level, prev) => log(`PRESSURE ${prev} -> ${level}`));
  pressure.start();
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let lastCpu = process.cpuUsage();
  const heartbeat = setInterval(() => {
    {
      const cpu = process.cpuUsage(lastCpu);
      lastCpu = process.cpuUsage();
      const cpuPct = Math.round(((cpu.user + cpu.system) / 1000) / WS_PING_INTERVAL_MS * 100);
      const p99 = Math.round(loopDelay.percentile(99) / 1e6);
      const max = Math.round(loopDelay.max / 1e6);
      loopDelay.reset();
      if (max >= LOOP_LAG_LOG_MS || cpuPct >= 50) {
        log(`LAG ${WS_PING_INTERVAL_MS / 1000}s p99=${p99}ms max=${max}ms cpu=${cpuPct}% clients=${wss.clients.size}`);
      }
    }
    for (const client of wss.clients) {
      if (alive.get(client) === false) {
        // Missed a full round — the socket is a corpse the OS has not reaped.
        // Terminate (not close): a half-open socket never answers the handshake.
        try { client.terminate(); } catch {}
        continue;
      }
      alive.set(client, false);
      try { client.ping(); } catch {}
    }
    // One aggregate line in place of two per sync block. Silent when idle, so
    // a quiet server writes nothing rather than a heartbeat's worth of noise.
    const s = drainSyncStats();
    if (s.blocks || s.overflow || s.timeout || s.resets) {
      const kb = (n: number) => Math.round(n / 1024);
      log(
        `sync ${WS_PING_INTERVAL_MS / 1000}s sessions=${s.sessions} blocks=${s.blocks} ` +
        `raw=${kb(s.rawBytes)}KB emitted=${kb(s.emittedBytes)}KB ` +
        `overflow=${s.overflow} timeout=${s.timeout} resets=${s.resets}`,
      );
    }
  }, WS_PING_INTERVAL_MS);
  heartbeat.unref();

  // Workspace changes push to every connected client — full tree +
  // generation. Clients stop polling; a missed event costs nothing because
  // the next one carries the entire state again.
  // Agent state pushes the moment a hook writes it — the last poll the web
  // client ran (3s runtime sweep) dies with this.
  // Agent state: one state machine per pane (agent-state.ts, agent-tracker.ts). It reads the process table and
  // Claude's status records every second (at once when a record changes), takes hooks as they come, and pushes
  // CMD.AGENT when the answer changes. It replaced the 3 s waiting sweep, the 60 s expiry sweep and the meta flags
  // they patched — every one of those existed to repair a flag a lost hook had left behind.
  const tracker = new AgentTracker({
    sessions: () => manager.list().map((info) => {
      const s = manager.get(info.id);
      return { id: info.id, childPid: s && !s.isDead ? s.childPid : null, lastOutputAt: s?.lastOutputAt ?? 0 };
    }),
    findAgent: async (shell) => {
      const procs = await psProcessesCached(900);
      const agy = findAgyIn(procs, shell);
      if (agy) return { pid: agy.pid, kind: 'agy' as const };
      const a = findAgentProcess(procs, shell);
      return a ? { pid: a.pid, kind: a.kind } : null;
    },
    sleepOf: (id) => {
      const st = sleeper?.stateOf(id);
      return st ? { state: st.state, since: st.since, reason: st.reason, ...(st.error ? { error: st.error } : {}) } : null;
    },
    onChange: (v, prev) => {
      sendPush(CMD.AGENT, agentPushOf(v, sleeper?.stateOf(v.pane) ?? null));
      void projectLegacy(v, prev);
    },
    onTurnEnd: (id, end) => settleTurn(id, end, pendingReports.get(id)),
    log,
  });

  /**
   * Meta keys older clients read (ccweb, pa, CLIs on other machines): written from the state machine's answer, never
   * by hooks. Remove when no reader is left (docs/local/261212_agent-state.html, step 6).
   */
  async function projectLegacy(v: AgentView, prev: AgentView | null) {
    const a = v.agent;
    const patch: Record<string, unknown> = {};
    const claude = a?.kind === 'claude';
    patch.claudeActive = claude && (a!.phase === 'running' || a!.phase === 'compacting' || a!.phase === 'waiting');
    patch.claudeTurnOpen = claude && !!a!.turn;
    if (claude && a!.turn) patch.claudeTurnAt = a!.turn.startedAt;
    patch.codexActive = a?.kind === 'codex' && a.phase === 'running';
    if (v.active) patch.agentActiveAt = Date.now();
    patch.claudeWaiting = claude && a!.phase === 'waiting'
      ? { for: a!.waiting?.for ?? 'input', ...(a!.waiting?.tool ? { tool: a!.waiting.tool } : {}), ...(a!.waiting?.agentId ? { agentId: a!.waiting.agentId } : {}), at: a!.since }
      : null;
    patch.claudeInterrupted = v.interrupted && claude ? { at: v.interrupted.at, reason: v.interrupted.reason === 'cancelled' ? 'interrupted' : v.interrupted.reason, ...(v.interrupted.message ? { message: v.interrupted.message } : {}) } : null;
    if (claude && a!.sessionId) patch.claudeSessionId = a!.sessionId;
    if (prev?.agent && !a) {
      // the agent is gone: its live conversation id with it (the Last* key keeps it for resume)
      if (prev.agent.kind === 'claude') patch.claudeSessionId = null;
      if (prev.agent.kind === 'codex') patch.codexSessionId = null;
    }
    try { await manager.setMeta(v.pane, patch); } catch { /* the session went away */ }
  }

  /**
   * A turn ended (hook or the state machine's own reading). The await waiting on this pane settles only if the
   * turn it ended was that await's: a turn that started before the await was created is an earlier one still
   * running when the prompt was queued — its Stop must not answer the queued question (3e8cda5, 4f3515f).
   */
  function settleTurn(id: number, end: { startedAt: number | null; outcome: string; hook: HookEv | null }, report?: StopReport) {
    const session = manager.get(id);
    const pending = interactions.pending(id);
    if (!session || !pending) return;
    if (end.startedAt !== null && end.startedAt < pending.createdAt - 1000) {
      log(`AGENT TURN-END session=${id} outcome=${end.outcome} — an earlier turn, interaction ${pending.id} keeps waiting`);
      return;
    }
    const outcome = end.outcome === 'done' ? 'completed' as const : 'failed' as const;
    const interrupted: Interrupted | undefined = end.outcome === 'done' ? undefined
      : { at: Date.now(), reason: end.outcome === 'error' ? 'error' : end.hook?.source === 'user' ? 'cancelled' : 'interrupted',
          ...(end.hook?.reason ? { message: end.hook.reason } : {}) } as Interrupted;
    void manager.getMeta(id).catch(() => ({})).then((meta) =>
      interactions.finish(session, outcome, meta as Record<string, unknown>, report ?? {}, interrupted)
        .then((settled) => log(`HTTP STOP session=${id} outcome=${outcome}${interrupted ? ` interrupted=${interrupted.reason}` : ''} interaction=${settled?.id ?? 'none'} source=${settled?.transcriptSource ?? '-'}`)));
  }

  /** The pane's last lines as text — the fallback reader for what the hooks and status file cannot say. */
  function screenLines(sessionId: number): string[] {
    const session = manager.get(sessionId);
    if (!session || session.isDead) return [];
    try { return session.screenTail(40).map((row) => row.map((run) => run.t).join('')); } catch { return []; }
  }

  // ── map 요약 주기: 서버 내장 타이머 ──
  // 별도 launchd plist였던 것을 흡수한다 — 서버가 유일한 상주 프로세스니
  // 주기의 거처도 여기다. 기본 off: 화면이 모델로 나가는 건 명시적 선택.
  // 요약 로직은 여전히 동봉 CLI(단일 원천), 실패는 서버 본체에 전파되지 않는다.
  let mapTimer: ReturnType<typeof setInterval> | null = null;
  let mapRunning = false;
  let mapFailures = 0;
  function parseMapInterval(raw: string | undefined): number {
    if (!raw) return 0;
    const m = String(raw).trim().match(/^(\d+)\s*(s|m|h)?$/);
    if (!m) return 0;
    const n = parseInt(m[1], 10);
    const unit = m[2] === 'h' ? 3600 : m[2] === 's' ? 1 : 60; // 단위 없으면 분
    const seconds = n * unit;
    return seconds >= 60 ? seconds * 1000 : 0; // 1분 미만은 오설정으로 보고 무시
  }
  function runMapRefresh() {
    if (mapRunning) return;
    if (pressure.high) { log(`MAP timer skipped: memory pressure ${pressure.level}`); return; }
    mapRunning = true;
    const cliPath = resolve(SERVER_DIR, 'ttym');
    // launchd가 띄운 서버는 최소 PATH라 claude 바이너리를 못 찾는다(실측 회귀).
    const path = [process.env.PATH, `${process.env.HOME}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin']
      .filter(Boolean).join(':');
    execFile(process.execPath, [cliPath, 'map', 'refresh', '--port', String(port)], {
      timeout: 200_000,
      env: { ...process.env, PATH: path },
    }, (error, _stdout, stderr) => {
      mapRunning = false;
      if (error) {
        mapFailures += 1;
        log(`MAP timer refresh failed (${mapFailures} in a row): ${(stderr || error.message).trim().slice(0, 160)}`);
        if (mapFailures >= 5 && mapTimer) {
          clearInterval(mapTimer);
          mapTimer = null;
          log('MAP timer suspended after 5 consecutive failures — fix the backend, then re-save map-interval');
        }
      } else {
        mapFailures = 0;
      }
    });
  }
  function armMapTimer(values: Record<string, string>) {
    if (mapTimer) { clearInterval(mapTimer); mapTimer = null; }
    const ms = parseMapInterval(values['map-interval']);
    if (ms <= 0) return;
    mapFailures = 0;
    mapTimer = setInterval(runMapRefresh, ms);
    mapTimer.unref();
    log(`MAP timer armed: every ${Math.round(ms / 1000)}s`);
  }
  armMapTimer(configStore.get());

  // Viewer tabs push the moment `ttym open` lands — whole state, never a diff.
  viewerStore.onChange((event) => sendPush(CMD.VIEW, event));

  function broadcastConfig(values: Record<string, string>) {
    armMapTimer(values); // 설정이 바뀌면 즉시 재장전 — 재시작 불필요
    sleeper?.configure(values);
    sendPush(CMD.CONFIG, { values });
  }

  const unsubscribeWorkspaceChanges = workspaceStore.onChange((event) => {
    // A tab closed or moved out: grant connections stop reaching it now, not at their next frame.
    for (const conn of embedConns.values()) conn.revalidate();
    sendPush(CMD.WORKSPACE, event);
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    const viewerId = randomUUID();
    const clientSessions = new Set<number>();
    // A grant connection until its HELLO proves otherwise: nothing is processed or pushed before.
    const embed: EmbedConn | null = (req.url || '/').split('?')[0] === EMBED_WS_PATH
      ? { grant: null, origin: String(req.headers.origin ?? ''), revalidate: () => revalidateEmbed() }
      : null;
    if (embed) {
      embedConns.set(ws, embed);
      // A socket that never says HELLO is not left holding a slot.
      const helloTimer = setTimeout(() => { if (!embed.grant) { try { ws.close(4401, 'no grant'); } catch {} } }, 10_000);
      helloTimer.unref?.();
      ws.once('close', () => clearTimeout(helloTimer));
    }

    /** Detach every session this grant connection no longer reaches. */
    function revalidateEmbed() {
      if (!embed?.grant) return;
      for (const sid of outOfScope(embed.grant.access, clientSessions, workspaceOf)) {
        manager.get(sid)?.removeViewer(viewerId);
        cleanupBatcher(sid);
        clientSessions.delete(sid);
        geometryUnsubs.get(sid)?.();
        geometryUnsubs.delete(sid);
        viewerAcks.get(viewerId)?.delete(sid);
        minAckTrim(manager, sid);
        log(`EMBED out-of-scope session=${sid} grant=${embed.grant.id}`);
        safeSend(ws, encode(sid, CMD.DESTROY));
      }
    }
    const batchers = new Map<number, SessionBatcher>();
    const exitWired = new Set<number>(); // prevent duplicate onExit per session
    // 기하 변경을 이 연결의 viewer에게 밀어주는 구독 — 연결 종료 시 해지
    const geometryUnsubs = new Map<number, () => void>();

    function getBatcher(sessionId: number): SessionBatcher {
      let batcher = batchers.get(sessionId);
      if (!batcher) {
        batcher = {
          pending: [],
          pendingBytes: 0,
          timer: null,
          pausedForBackpressure: false,
          drainTimer: null,
          pausedView: false,
          acking: false,
          sentEntries: [],
          unackedBytes: 0,
          lastSentSeq: 0,
        };
        batchers.set(sessionId, batcher);
      }
      return batcher;
    }

    function flush(sessionId: number, batcher: SessionBatcher) {
      batcher.timer = null;
      if (batcher.pendingBytes === 0 || ws.readyState !== WebSocket.OPEN) return;

      const seq = batcher.pending[batcher.pending.length - 1]!.seq;
      const payload = Buffer.allocUnsafe(batcher.pendingBytes);
      let offset = 0;
      for (const chunk of batcher.pending) {
        chunk.data.copy(payload, offset);
        offset += chunk.data.length;
      }

      batcher.pending = [];
      batcher.pendingBytes = 0;
      safeSend(ws, encodeData(sessionId, seq, payload));
      recordSent(batcher, seq, payload.length);

      // backpressure: 이 viewer(ws)만 대상, PTY는 멈추지 않음
      if (batcher.acking) {
        if (!batcher.pausedForBackpressure && batcher.unackedBytes > ACK_HIGH_WATER) {
          batcher.pausedForBackpressure = true;
          manager.get(sessionId)?.pauseViewer(viewerId);
        }
      } else if (!batcher.pausedForBackpressure && ws.bufferedAmount > WS_HIGH_WATER) {
        batcher.pausedForBackpressure = true;
        // PTY pause 대신 viewer를 pause — 느린 viewer는 drop 후 snapshot 복구
        const session = manager.get(sessionId);
        if (session) session.pauseViewer(viewerId);

        batcher.drainTimer = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) {
            clearInterval(batcher.drainTimer!);
            batcher.drainTimer = null;
            return;
          }
          if (ws.bufferedAmount <= WS_LOW_WATER) {
            batcher.pausedForBackpressure = false;
            clearInterval(batcher.drainTimer!);
            batcher.drainTimer = null;
            if (session && !session.isDead) {
              session.resumeViewer(viewerId);
              // snapshot 전송으로 빠진 구간 복구
              safeSend(ws, encodeSnapshot(sessionId, session.lastSeq, Buffer.from(session.viewerSnapshot())));
              noteSnapshotSent(batcher, session.lastSeq);
            }
          }
        }, 25);
      }
    }

    /**
     * 보낸 프레임 기록. ACK를 보내는 클라이언트만 이 장부로 흐름을 조절한다 — ACK를 한 번도 안 보내는
     * 연결은 장부가 끝없이 길어졌다(2026-11-06 Codex 검토). 그런 연결은 상한에서 비운다(bufferedAmount가 대신 조절).
     */
    function recordSent(batcher: SessionBatcher, seq: number, bytes: number) {
      if (!batcher.acking && batcher.sentEntries.length >= MAX_UNACKED_ENTRIES) {
        batcher.sentEntries = [];
        batcher.unackedBytes = 0;
      }
      batcher.sentEntries.push({ seq, bytes });
      batcher.unackedBytes += bytes;
      batcher.lastSentSeq = seq;
    }

    /**
     * 링의 [fromSeq 이후] 구간을 REPLAY_FRAME_BYTES 단위 프레임으로 묶어 보낸다. 합이 REPLAY_MAX_BYTES를
     * 넘으면 false — 호출자가 스냅샷으로 대신한다.
     */
    function sendDelta(sessionId: number, session: Session, batcher: SessionBatcher, fromSeq: number): boolean {
      const chunks = session.ring.since(fromSeq);
      let total = 0;
      for (const chunk of chunks) total += chunk.data.length;
      if (total > REPLAY_MAX_BYTES) return false;
      let group: Buffer[] = [];
      let groupBytes = 0;
      let groupSeq = fromSeq;
      const flushGroup = () => {
        if (groupBytes === 0) return;
        safeSend(ws, encodeData(sessionId, groupSeq, Buffer.concat(group, groupBytes)));
        recordSent(batcher, groupSeq, groupBytes);
        group = [];
        groupBytes = 0;
      };
      for (const chunk of chunks) {
        group.push(chunk.data);
        groupBytes += chunk.data.length;
        groupSeq = chunk.seq;
        if (groupBytes >= REPLAY_FRAME_BYTES) flushGroup();
      }
      flushGroup();
      return true;
    }

    /** A snapshot supersedes everything in flight — reset ack accounting. */
    function noteSnapshotSent(batcher: SessionBatcher, watermark: number) {
      batcher.sentEntries = [];
      batcher.unackedBytes = 0;
      batcher.lastSentSeq = watermark;
    }

    /**
     * A resync starts the viewer's stream accounting over. Whatever the
     * batcher believed before — a paused view, a backpressure stall with its
     * drain timer, batched chunks the resync is about to supersede, an ack
     * window for frames now irrelevant — kept ruling AFTER the resync, and a
     * re-attached viewer could sit behind a stale pausedView flag dropping
     * every live byte with no signal that would ever clear it.
     */
    function resetBatcherForResync(batcher: SessionBatcher) {
      if (batcher.timer) { clearTimeout(batcher.timer); batcher.timer = null; }
      if (batcher.drainTimer) { clearInterval(batcher.drainTimer); batcher.drainTimer = null; }
      batcher.pending = [];
      batcher.pendingBytes = 0;
      batcher.sentEntries = [];
      batcher.unackedBytes = 0;
      batcher.pausedForBackpressure = false;
    }

    /**
     * Resync a viewer at `fromSeq`: delta replay when it is small and honest,
     * snapshot otherwise. Three ways a delta can lie or hurt, all measured on
     * production before this existed:
     *  - fromSeq ahead of the session (watermark from a previous server boot;
     *    seqs restart at 1 on recovery) — since() is empty, the viewer would
     *    get nothing and stay blank forever;
     *  - delta bigger than REPLAY_MAX_BYTES — a long-hidden pane can owe the
     *    whole ring (1MB), which replays as a slow visible pour where one
     *    capped snapshot paints atomically;
     *  - chunk-per-frame replay — 1MB of ring arrived as 137k tiny frames.
     *    Replay merges chunks into few frames, each stamped with the last
     *    seq it contains.
     */
    function sendResync(sessionId: number, session: Session, batcher: SessionBatcher, fromSeq: number) {
      // A sleeping agent's pane shows its last screen, never the shell under it.
      const frozen = session.frozenView();
      if (frozen) {
        safeSend(ws, encodeSnapshot(sessionId, frozen.seq, Buffer.from(frozen.snapshot)));
        noteSnapshotSent(batcher, frozen.seq);
        return;
      }
      if (!session.shouldForceSnapshotReplay() && session.integrity === 'healthy' && fromSeq > 0
          && fromSeq <= session.lastSeq && session.ring.canReplaySince(fromSeq)) {
        if (sendDelta(sessionId, session, batcher, fromSeq)) return;
      }
      safeSend(ws, encodeSnapshot(sessionId, session.lastSeq, Buffer.from(session.viewerSnapshot())));
      noteSnapshotSent(batcher, session.lastSeq);
    }

    /** Ack through `seq`: shrink the unacked window; resume a paused viewer
     *  once the client has digested down to the low-water mark. */
    function handleViewerAck(sessionId: number, seq: number) {
      const batcher = batchers.get(sessionId);
      if (!batcher) return;
      batcher.acking = true;
      // shift()를 반복하면 큰 배열에서 O(n²) — 개수를 센 뒤 한 번에 잘라낸다.
      let n = 0;
      while (n < batcher.sentEntries.length && batcher.sentEntries[n]!.seq <= seq) {
        batcher.unackedBytes -= batcher.sentEntries[n]!.bytes;
        n++;
      }
      if (n > 0) batcher.sentEntries.splice(0, n);
      if (batcher.unackedBytes < 0) batcher.unackedBytes = 0;

      if (batcher.pausedForBackpressure && batcher.unackedBytes <= ACK_LOW_WATER) {
        batcher.pausedForBackpressure = false;
        const session = manager.get(sessionId);
        if (!session || session.isDead) return;
        session.resumeViewer(viewerId);
        // Catch up on what was dropped while paused: delta if the ring still
        // has it, one atomic snapshot otherwise.
        // 재접속과 같은 규칙: 작으면 묶어서, 크면(이전엔 링 전체 4MB를 조각마다) 스냅샷 한 장.
        if (!session.shouldForceSnapshotReplay() && session.ring.canReplaySince(batcher.lastSentSeq)
            && sendDelta(sessionId, session, batcher, batcher.lastSentSeq)) {
          // sent
        } else {
          safeSend(ws, encodeSnapshot(sessionId, session.lastSeq, Buffer.from(session.viewerSnapshot())));
          noteSnapshotSent(batcher, session.lastSeq);
        }
      }
    }

    function enqueueData(sessionId: number, batcher: SessionBatcher, data: Buffer, seq: number) {
      if (batcher.pausedView || batcher.pausedForBackpressure) return;
      batcher.pending.push({ data, seq });
      batcher.pendingBytes += data.length;

      if (batcher.pendingBytes >= MAX_BATCH_BYTES) {
        if (batcher.timer) {
          clearTimeout(batcher.timer);
          batcher.timer = null;
        }
        flush(sessionId, batcher);
        return;
      }

      // Small data (typing echo): flush immediately, no batching delay
      if (batcher.pendingBytes <= IMMEDIATE_THRESHOLD && !batcher.timer) {
        queueMicrotask(() => flush(sessionId, batcher));
        return;
      }

      if (!batcher.timer) batcher.timer = setTimeout(() => flush(sessionId, batcher), BATCH_MS);
    }

    function wireSession(sessionId: number, mode: 'readwrite' | 'readonly' = 'readwrite') {
      const session = manager.get(sessionId);
      if (!session) return;

      // 같은 viewer가 이미 이 세션에 붙어있으면 제거 후 재등록
      if (session.hasViewer(viewerId)) {
        session.removeViewer(viewerId);
      }

      const batcher = getBatcher(sessionId);
      const dataCb = (data: Buffer, seq: number) => enqueueData(sessionId, batcher, data, seq);

      session.addViewer(viewerId, dataCb, mode);
      session.onResync(viewerId, () => {
        resetBatcherForResync(batcher);
        safeSend(ws, encodeSnapshot(sessionId, session.lastSeq, Buffer.from(session.viewerSnapshot())));
        noteSnapshotSent(batcher, session.lastSeq);
      });
      clientSessions.add(sessionId);

      // 서버→클라 RESIZE: PTY 기하의 진실은 서버 하나고, follow 뷰어(모바일)는
      // 이 프레임으로 추종한다. fit 뷰어는 무시 — 수신은 선언일 뿐 강제가 아니다.
      if (!geometryUnsubs.has(sessionId)) {
        geometryUnsubs.set(sessionId, session.onGeometry((cols, rows) => {
          const geo = Buffer.allocUnsafe(4);
          geo.writeUInt16LE(cols, 0);
          geo.writeUInt16LE(rows, 2);
          safeSend(ws, encode(sessionId, CMD.RESIZE, geo));
        }));
      }

      if (!exitWired.has(sessionId)) {
        exitWired.add(sessionId);
        session.onExit((code) => {
          log(`EXIT session=${sessionId} code=${code}`);
          const b = batchers.get(sessionId);
          if (b) {
            if (b.timer) { clearTimeout(b.timer); b.timer = null; }
            if (b.drainTimer) { clearInterval(b.drainTimer); b.drainTimer = null; }
            flush(sessionId, b);
          }
          clientSessions.delete(sessionId);
          batchers.delete(sessionId);
          exitWired.delete(sessionId);
          geometryUnsubs.get(sessionId)?.();
          geometryUnsubs.delete(sessionId);
          safeSend(ws, encode(sessionId, CMD.DESTROY));
        });
      }
    }

    function cleanupBatcher(sessionId: number) {
      const batcher = batchers.get(sessionId);
      if (batcher) {
        if (batcher.timer) { clearTimeout(batcher.timer); batcher.timer = null; }
        if (batcher.drainTimer) { clearInterval(batcher.drainTimer); batcher.drainTimer = null; }
      }
      batchers.delete(sessionId);
    }

    // 아직 복원 중인 세션으로 온 프레임(ATTACH·입력)은 그 세션이 돌아올 때까지 미룬다. 줄은 세션마다 따로 —
    // 웹은 pane 전부를 이 연결 하나로 보내므로, 늦은 pane 하나가 다른 pane의 ATTACH·입력·ACK를 붙잡으면 안 된다.
    // 순서는 같은 세션 안에서만 지키면 된다.
    const deferred = new Map<number, { tail: Promise<void>; count: number }>();
    ws.on('message', (raw) => {
      const id = decodeClientFrame(toBuffer(raw))?.sessionId;
      if (id === undefined || id === 0) { handleFrame(raw); return; }
      const line = deferred.get(id);
      if (!line && !manager.isPending(id)) { handleFrame(raw); return; }
      const entry = line ?? { tail: Promise.resolve(), count: 0 };
      entry.count++;
      entry.tail = entry.tail
        .then(() => manager.whenRecovered(id))
        .then(() => handleFrame(raw))
        .catch((e) => log('WS deferred frame error', e))
        .finally(() => { if (--entry.count === 0 && deferred.get(id) === entry) deferred.delete(id); });
      deferred.set(id, entry);
    });
    const handleFrame = (raw: WebSocket.RawData) => {
      const buf = toBuffer(raw);
      if (buf.length < 3) return;

      // Inbound frames come from a client: their DATA is bare input bytes,
      // never seq-prefixed. decodeClientFrame, not decode.
      const frame = decodeClientFrame(buf);
      if (!frame) return;
      const { sessionId, cmd, payload } = frame;

      // Grant connections (docs/embedding.md): the first frame is HELLO with the grant;
      // after that every frame is checked against it — expiry and revocation included.
      if (embed) {
        if (!embed.grant) {
          const hello = cmd === CMD.HELLO ? parseJson<{ grant?: string }>(payload) : null;
          const grant = grants.lookup(hello?.grant);
          const consumer = grant ? embedConsumers.get(grant.consumerId) : undefined;
          if (!grant || !consumer || !consumer.origins.includes(embed.origin)) {
            log(`EMBED refuse ws ${grant ? `grant=${grant.id} origin=${embed.origin}` : 'no or bad grant'}`);
            try { ws.close(4401, 'grant required'); } catch {}
            return;
          }
          embed.grant = grant;
          log(`EMBED open grant=${grant.id} consumer=${grant.consumerId} subject=${grant.subject || '-'} viewer=${viewerId.slice(0, 8)}`);
          return;
        }
        if (!grants.alive(embed.grant)) return; // onEnd closes the socket
        if (!authorizeInbound(embed.grant.access, cmd, sessionId, workspaceOf)) {
          if (cmd === CMD.ATTACH) safeSend(ws, encode(sessionId, CMD.ATTACH, jsonPayload({ ok: false, error: 'not in this grant' })));
          return;
        }
        if (cmd === CMD.LIST) {
          safeSend(ws, encode(0, CMD.LIST, jsonPayload(filterList(embed.grant.access, manager.list(), workspaceOf))));
          return;
        }
        if (cmd === CMD.HELLO) return;
      }

      switch (cmd) {
        case CMD.HELLO:
          log('HELLO');
          break;

        case CMD.LIST: {
          const sessions = manager.list();
          log(`LIST -> ${sessions.length} sessions`);
          safeSend(ws, encode(0, CMD.LIST, jsonPayload(sessions)));
          break;
        }

        case CMD.CREATE: {
          let requestId: number | undefined;
          let opts: { cmd: string[]; cols: number; rows: number; cwd?: string } = { cmd: [DEFAULT_SHELL], cols: 80, rows: 24 };

          if (payload.length > 0) {
            try {
              const parsed = JSON.parse(payload.toString());
              requestId = parsed.requestId;
              if (Array.isArray(parsed.cmd)) opts.cmd = parsed.cmd;
              if (Number.isInteger(parsed.cols) && parsed.cols > 0) opts.cols = parsed.cols;
              if (Number.isInteger(parsed.rows) && parsed.rows > 0) opts.rows = parsed.rows;
              if (typeof parsed.cwd === 'string' && parsed.cwd.trim()) opts.cwd = parsed.cwd;
            } catch {
              safeSend(ws, encode(0, CMD.CREATE, jsonPayload({ requestId, ok: false, error: 'invalid payload' })));
              break;
            }
          }

          manager.create(opts.cmd, opts.cols, opts.rows, opts.cwd).then((session) => {
            log(`CREATE session=${session.id} pid=${session.pid} cmd=${opts.cmd.join(' ')}`);
            safeSend(ws, encode(session.id, CMD.CREATE, jsonPayload({ requestId, ok: true })));
            wireSession(session.id);
            // Send initial snapshot (holder may have buffered output before
            // viewer was added). Booked like every other snapshot — without
            // noteSnapshotSent the batcher's lastSentSeq stayed 0 and the
            // client's ack of this very watermark read as a claim about
            // frames never sent.
            const snap = session.snapshot();
            if (snap.length > 0) {
              safeSend(ws, encodeSnapshot(session.id, session.lastSeq, Buffer.from(snap)));
              noteSnapshotSent(getBatcher(session.id), session.lastSeq);
            }
          }).catch((error) => {
            console.error('Failed to create session:', error);
            safeSend(ws, encode(0, CMD.CREATE, jsonPayload({ requestId, ok: false, error: 'spawn failed' })));
          });
          break;
        }

        case CMD.ATTACH: {
          const meta = parseJson<{ fromSeq?: number; cols?: number; rows?: number; mode?: string; borrow?: boolean }>(payload);
          const session = manager.get(sessionId);
          if (!session || session.isDead) {
            safeSend(ws, encode(sessionId, CMD.ATTACH, jsonPayload({ ok: false, error: 'session not found' })));
            break;
          }

          // A grant without terminal.write attaches read-only whatever it asked for —
          // a readwrite attach resizes the PTY.
          const mode = meta?.mode === 'readonly' || (embed?.grant && !canWrite(embed.grant.access, sessionId, workspaceOf))
            ? 'readonly' as const : 'readwrite' as const;

          // readwrite viewer만 resize 가능. borrow를 실어 왔으면 장부에 적는다 —
          // 그래야 그 뷰어가 떠날 때 이전 기하로 돌아간다. zen이 재부착으로
          // 들어오면서 첫 기하를 여기 싣기 때문에 이 갈래가 필요하다.
          if (mode === 'readwrite' && meta?.cols && meta?.rows) {
            if (meta.borrow) session.borrowResize(viewerId, meta.cols, meta.rows);
            else session.viewerResize(meta.cols, meta.rows);
          }

          const fromSeq = meta?.fromSeq ?? 0;
          // 크기도 남긴다 — 누가 PTY 를 줄였는지 로그로 보이게.
          log(`ATTACH session=${sessionId} viewer=${viewerId.slice(0, 8)} mode=${mode} fromSeq=${fromSeq}${mode === 'readwrite' && meta?.cols && meta?.rows ? ` size=${meta.cols}x${meta.rows}${meta.borrow ? ' borrow' : ''}` : ''}`);
          safeSend(ws, encode(sessionId, CMD.ATTACH, jsonPayload({ ok: true, ...session.info() })));

          {
            const batcher = getBatcher(sessionId);
            resetBatcherForResync(batcher);
            batcher.pausedView = false; // attaching IS viewing
            sendResync(sessionId, session, batcher, fromSeq);
          }

          wireSession(sessionId, mode);
          break;
        }

        case CMD.DETACH: {
          const session = manager.get(sessionId);
          if (session && !session.isDead) {
            session.removeViewer(viewerId);
            cleanupBatcher(sessionId);
            clientSessions.delete(sessionId);
            // A departed viewer's ack floor must not keep the ring from
            // trimming for everyone else.
            viewerAcks.get(viewerId)?.delete(sessionId);
            minAckTrim(manager, sessionId);
            log(`DETACH session=${sessionId} viewer=${viewerId.slice(0, 8)}`);
          }
          safeSend(ws, encode(sessionId, CMD.DETACH, jsonPayload({ ok: true })));
          break;
        }

        case CMD.SNAPSHOT: {
          const session = manager.get(sessionId);
          if (session && !session.isDead) {
            const frozen = session.frozenView();
            const seq = frozen ? frozen.seq : session.lastSeq;
            safeSend(ws, encodeSnapshot(sessionId, seq, Buffer.from(frozen ? frozen.snapshot : session.viewerSnapshot())));
            noteSnapshotSent(getBatcher(sessionId), seq);
          }
          break;
        }

        case CMD.ACK: {
          const ackMeta = parseJson<{ seq: number }>(payload);
          const seq = ackMeta?.seq;
          // An ack is a claim ("I parsed through seq") that feeds directly
          // into ring truncation — so it is validated like one: integral,
          // monotonic for this viewer, and no further than what this viewer
          // was actually sent. One bogus future ack used to flush the entire
          // ring for every viewer.
          if (!Number.isInteger(seq) || seq! <= 0) break;
          const ackBatcher = batchers.get(sessionId);
          if (!ackBatcher || seq! > ackBatcher.lastSentSeq) break;
          const prevAck = viewerAcks.get(viewerId)?.get(sessionId) ?? 0;
          if (seq! < prevAck) break;
          updateViewerAck(viewerId, sessionId, seq!);
          handleViewerAck(sessionId, seq!);
          minAckTrim(manager, sessionId);
          break;
        }

        case CMD.PAUSE_VIEW: {
          const session = manager.get(sessionId);
          if (session) {
            session.pauseViewer(viewerId);
            const batcher = batchers.get(sessionId);
            if (batcher) batcher.pausedView = true;
            trace(`PAUSE_VIEW session=${sessionId} viewer=${viewerId.slice(0, 8)}`);
          }
          break;
        }

        case CMD.RESUME_VIEW: {
          const session = manager.get(sessionId);
          const meta = parseJson<{ fromSeq?: number }>(payload);
          if (session && !session.isDead) {
            const batcher = getBatcher(sessionId);
            resetBatcherForResync(batcher);
            batcher.pausedView = false;

            const fromSeq = meta?.fromSeq ?? 0;
            sendResync(sessionId, session, batcher, fromSeq);

            session.resumeViewer(viewerId);
            trace(`RESUME_VIEW session=${sessionId} viewer=${viewerId.slice(0, 8)} fromSeq=${fromSeq}`);
          }
          break;
        }

        case CMD.DATA: {
          // readonly viewer는 입력 무시
          const session = manager.get(sessionId);
          if (session && !session.isDead) {
            const viewer = session.getViewer(viewerId);
            if (viewer && viewer.mode === 'readwrite') {
              session.write(Buffer.from(payload));
            }
          }
          break;
        }

        case CMD.RESIZE:
          if (payload.length >= 4) {
            const cols = (payload[0] | (payload[1] << 8));
            const rows = (payload[2] | (payload[3] << 8));
            // 5번째 바이트(선택): 0/부재 = 보통 resize · 1 = 빌림 · 2 = 반납.
            // 구 클라이언트는 4바이트만 보내므로 완전 하위호환.
            const flag = payload.length >= 5 ? payload[4] : 0;
            const session = manager.get(sessionId);
            if (session && !session.isDead) {
              const viewer = session.getViewer(viewerId);
              if (viewer && viewer.mode === 'readwrite') {
                if (flag === 2) session.releaseBorrow(viewerId);
                else if (cols > 0 && rows > 0) {
                  if (flag === 1) session.borrowResize(viewerId, cols, rows);
                  else session.viewerResize(cols, rows);
                }
              }
            }
          }
          break;

        case CMD.DESTROY:
          manager.destroy(sessionId);
          clientSessions.delete(sessionId);
          cleanupBatcher(sessionId);
          break;

        case CMD.PAUSE:
          manager.get(sessionId)?.pause();
          break;

        case CMD.RESUME:
          manager.get(sessionId)?.resume();
          break;
      }
    };

    ws.on('close', () => {
      embedConns.delete(ws);
      log(`WS close viewer=${viewerId.slice(0, 8)} - detaching ${clientSessions.size} sessions`);
      manager.detachViewer(viewerId, clientSessions);
      const ackedSessions = [...(viewerAcks.get(viewerId)?.keys() ?? [])];
      removeViewerAcks(viewerId);
      for (const sid of ackedSessions) minAckTrim(manager, sid);
      for (const [, batcher] of batchers) {
        if (batcher.timer) clearTimeout(batcher.timer);
        if (batcher.drainTimer) clearInterval(batcher.drainTimer);
      }
      batchers.clear();
      clientSessions.clear();
      for (const unsub of geometryUnsubs.values()) unsub();
      geometryUnsubs.clear();
    });
  });

  httpServer.keepAliveTimeout = 1000;
  httpServer.headersTimeout = 3000;
  httpServer.requestTimeout = 10000;

  await new Promise<void>((resolve) => httpServer.listen(port, bindHost, resolve));

  // The embed admin listener: grant mint and revoke, nothing else (embed/http.ts).
  // TTYM_EMBED_ADMIN = a socket path (default <home>/embed.sock), host:port for a
  // consumer in another container, or "off".
  const embedAdmin = await listenEmbedAdmin(embedDeps, log);

  // Hooks address the server that owns their session — not a hardcoded 7690.
  const boundPort = (httpServer.address() as { port: number } | null)?.port ?? port;
  remote.port = boundPort;
  manager.setExtraSessionEnv({ TTYM_PORT: String(boundPort) });

  sleeper = new AgentSleeper({
    pressureHigh: () => pressure.high,
    sessions: {
      get: (id) => manager.get(id),
      ids: () => manager.list().map((s) => s.id),
      getMeta: (id) => manager.getMeta(id),
      setMeta: (id, patch) => manager.setMeta(id, patch),
    },
    hasPendingInteraction: (id) => interactions.hasPending(id),
    listProcesses: psProcesses,
    readArgv,
    recentProcesses: psProcessesCached,
    agentStatus: readAgentStatus,
    kill: (pid, signal) => { try { process.kill(pid, signal); } catch {} },
    onState: (id, _sleep: SleepState | null) => tracker.publish(id),
    agentView: (id) => tracker.view(id),
    agentBusy: (id) => tracker.busy(id),
    resnapshot: (id) => manager.get(id)?.resyncAll(),
    port: boundPort,
    runtimeDir: manager.runtimeDir,
    log,
  });
  const restoreSleep = sleeper;
  manager.setRecoveredHook((id) => restoreSleep.restoreOne(id));
  await sleeper.restore();
  // 스냅샷으로 새로 띄운 세션(restoreWorkspace)은 훅을 안 거친다 — 다 끝난 뒤 한 번 더
  void bootDone.then(() => restoreSleep.restore());
  sleeper.configure(configStore.get());

  // Agent hooks spooled while this server was down (scripts/ttym-agent-hook.sh): read them into the state machine.
  // Each carries its own time, so a late one cannot overturn what the process table and status records say now.
  const spoolPath = resolve(`/tmp/ttym-${process.getuid?.() ?? 0}`, `hook-spool-${boundPort}.jsonl`);
  const drainSpool = async () => {
    const taking = `${spoolPath}.${process.pid}`;
    try { await renameFs(spoolPath, taking); } catch { return; }
    let text = '';
    try { text = await readFileFs(taking, 'utf8'); } catch { /* raced */ }
    await unlinkFs(taking).catch(() => {});
    let n = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const { pane, body } = JSON.parse(line) as { pane: number; body: Record<string, unknown> };
        const ev = hookEventFrom(body, Date.now(), true);
        if (ev && manager.get(pane)) { await tracker.ingest(pane, ev); n++; }
      } catch { /* one bad line is not the rest */ }
    }
    if (n) log(`AGENT SPOOL ingested ${n} hook event(s) sent while the server was away`);
  };
  tracker.start();
  await drainSpool();
  const spoolTimer = setInterval(() => { void drainSpool(); }, 5_000);
  spoolTimer.unref();

  return {
    manager,
    agentBus,
    wss,
    httpServer,
    close: async () => {
      sleeper?.stop();
      grants.close();
      clearInterval(grantSweep);
      embedAdmin?.close();
      markCleanExit();
      tracker.stop();
      clearInterval(heartbeat);
      pressure.stop();
      loopDelay.disable();
      unsubscribeWorkspaceChanges();
      if (gcTimer) clearInterval(gcTimer);
      fileBridge?.stop?.();
      agentBus?.close?.();
      // Save the workspace layouts first. They are a few KB, while
      // manager.shutdown() serializes every session's scrollback and can take
      // seconds. Running the heavy step first means a shutdown that hits the
      // deadline in index.ts loses the layouts — which is exactly how sessions
      // came back unreachable after a reboot before.
      //
      // flush() rather than save(): mutations queue their write on a microtask,
      // so a change that arrived while we were tearing down is scheduled but not
      // yet running. save() only writes what is dirty at the moment it is called
      // and returns before that queued write lands — the last edit before a
      // restart was quietly dropped.
      await workspaceStore.flush();
      await viewerStore.flush();
      await manager.shutdown(); // persist + don't kill holders
      await new Promise<void>((resolve, reject) => {
        wss.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

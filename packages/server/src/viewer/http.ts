/**
 * HTTP adapter for the viewer. Two surfaces, kept apart on purpose:
 *
 *   control  /api/sessions/:sid/views…   JSON, mutates, pushed as CMD.VIEW
 *   content  /view/<cap>/<rel>           GET/HEAD bytes, read-only CORS, nosniff
 *
 * The split lets an <iframe> resolve `./style.css` under a trailing-slash
 * prefix, and keeps the content surface's headers (read-only CORS,
 * nosniff, Range) apart from the API's.
 * Note `/view` is a route, not an origin — a sandboxed frame with
 * allow-same-origin would still be us. The web app never grants that to a
 * local file.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViewPresentation } from '@ttym/protocol';
import { toPublicState, type ViewerStore } from './store.js';
import type { ViewerService } from './service.js';
import { serveContent, PREFLIGHT_HEADERS } from './content.js';
import { readState, writeState, STATE_MAX_BYTES } from './canvas.js';

const BODY_MAX_BYTES = 64 * 1024;

export interface ViewerHttpDeps {
  store: ViewerStore;
  service: ViewerService;
  sessionExists: (sessionId: number) => boolean;
  /** The session's cwd, for suffix matching a path that does not exist. */
  sessionCwd: (sessionId: number) => Promise<string | undefined>;
  json: (status: number, body: unknown) => void;
  readBody: () => Promise<string>;
  log?: (...args: unknown[]) => void;
}

/** Control surface. Returns true when the request was one of ours. */
export function handleViewerApi(req: IncomingMessage, path: string, deps: ViewerHttpDeps): boolean {
  const m = path.match(/^\/api\/sessions\/(\d+)\/views(?:\/([A-Za-z0-9]+))?$/);
  if (!m) return false;
  const sessionId = parseInt(m[1]!, 10);
  const itemId = m[2];
  const { store, service, json } = deps;

  if (!deps.sessionExists(sessionId)) { json(404, { error: 'not found' }); return true; }

  if (!itemId && req.method === 'GET') {
    const state = store.get(sessionId);
    json(200, state ? toPublicState(state) : null);
    return true;
  }

  if (!itemId && req.method === 'POST') {
    deps.readBody().then(async (body) => {
      if (body.length > BODY_MAX_BYTES) { json(413, { error: 'body too large' }); return; }
      let parsed: { targets?: unknown; presentation?: unknown; root?: unknown; cwd?: unknown };
      try { parsed = JSON.parse(body); } catch { json(400, { error: 'invalid body' }); return; }
      const targets = Array.isArray(parsed.targets) ? parsed.targets.filter((t): t is string => typeof t === 'string') : [];
      if (targets.length === 0) { json(400, { error: 'targets required' }); return; }
      const presentation: ViewPresentation | undefined = parsed.presentation === 'full' ? 'full' : parsed.presentation === 'pane' ? 'pane' : undefined;
      const root = typeof parsed.root === 'string' && parsed.root.startsWith('/') ? parsed.root : undefined;
      const cwd = typeof parsed.cwd === 'string' && parsed.cwd.startsWith('/') ? parsed.cwd : await deps.sessionCwd(sessionId);
      const { state, results } = await service.open(sessionId, targets, { presentation, root, cwd });
      deps.log?.(`VIEW open session=${sessionId} ${results.map((r) => (r.ok ? `${r.id}:${r.rev}${r.matched ? ` matched=${r.matched} for=${r.target}` : ''}` : `!${r.error}`)).join(' ')}`);
      const anyOk = results.some((r) => r.ok);
      json(anyOk ? 200 : 404, { state: state ? toPublicState(state) : null, results });
    }).catch(() => json(500, { error: 'open failed' }));
    return true;
  }

  if (!itemId && req.method === 'DELETE') {
    service.closeAll(sessionId);
    deps.log?.(`VIEW close session=${sessionId} all`);
    json(200, { state: null });
    return true;
  }

  if (itemId && req.method === 'DELETE') {
    const before = store.get(sessionId);
    if (!before || !before.items.some((item) => item.id === itemId)) { json(404, { error: 'no such tab' }); return true; }
    const state = service.close(sessionId, itemId);
    deps.log?.(`VIEW close session=${sessionId} ${itemId} left=${state?.items.length ?? 0}`);
    json(200, { state: state ? toPublicState(state) : null });
    return true;
  }

  json(405, { error: 'method not allowed' });
  return true;
}

/** Content surface. Returns true when the request was one of ours. */
export function handleViewContent(req: IncomingMessage, res: ServerResponse, path: string, deps: Pick<ViewerHttpDeps, 'store'>): boolean {
  const m = path.match(/^\/view\/([a-f0-9]{32})(?:\/(.*))?$/);
  if (!m) return false;
  if (req.method === 'OPTIONS') { res.writeHead(204, PREFLIGHT_HEADERS); res.end(); return true; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return true; }
  const cap = m[1]!;
  const rel = m[2] ?? '';
  const hit = deps.store.byCap(cap);
  if (!hit) { res.writeHead(404, { 'Cache-Control': 'private, no-cache' }); res.end('not found'); return true; }
  let decoded: string;
  try { decoded = decodeURIComponent(rel); } catch { res.writeHead(400); res.end('bad path'); return true; }
  serveContent(req, res, hit.item, decoded).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  return true;
}

/**
 * Canvas surface (`ttym canvas`):
 *
 *   POST   /api/sessions/:sid/canvas         {dir}  this directory becomes the canvas (made if missing)
 *   DELETE /api/sessions/:sid/canvas                the canvas tab closes; the files stay
 *   GET    /api/sessions/:sid/canvas/state?file=    what a page saved with ttym.save()
 *   POST   /api/sessions/:sid/canvas/state   {file, state}
 */
export function handleCanvasApi(req: IncomingMessage, path: string, query: URLSearchParams, deps: ViewerHttpDeps): boolean {
  const m = path.match(/^\/api\/sessions\/(\d+)\/canvas(\/state)?$/);
  if (!m) return false;
  const sessionId = parseInt(m[1]!, 10);
  const { store, service, json } = deps;
  if (!deps.sessionExists(sessionId)) { json(404, { error: 'not found' }); return true; }

  if (!m[2] && req.method === 'POST') {
    deps.readBody().then(async (body) => {
      let parsed: { dir?: unknown };
      try { parsed = JSON.parse(body || '{}'); } catch { json(400, { error: 'invalid body' }); return; }
      if (typeof parsed.dir !== 'string' || !parsed.dir.startsWith('/')) { json(400, { error: 'dir (absolute) required' }); return; }
      const r = await service.openCanvas(sessionId, parsed.dir);
      if (!r.ok) { json(400, { error: r.error }); return; }
      deps.log?.(`CANVAS open session=${sessionId} ${r.item.id}:${r.item.rev} dir=${r.item.target}${r.created ? ' (created)' : ''}`);
      json(200, { state: toPublicState(r.state), item: { id: r.item.id, dir: r.item.target, rev: r.item.rev }, created: r.created });
    }).catch(() => json(500, { error: 'canvas failed' }));
    return true;
  }

  if (!m[2] && req.method === 'DELETE') {
    const item = service.canvasOf(sessionId);
    if (!item) { json(404, { error: 'no canvas' }); return true; }
    const state = service.close(sessionId, item.id);
    deps.log?.(`CANVAS close session=${sessionId} ${item.id}`);
    json(200, { state: state ? toPublicState(state) : null, dir: item.target });
    return true;
  }

  if (!m[2] && req.method === 'GET') {
    const item = service.canvasOf(sessionId);
    json(200, item ? { id: item.id, dir: item.target, rev: item.rev } : null);
    return true;
  }

  if (m[2]) {
    const item = service.canvasOf(sessionId);
    if (!item?.root) { json(404, { error: 'no canvas' }); return true; }
    if (req.method === 'GET') {
      const file = query.get('file') ?? 'index.html';
      readState(item.root, file).then((state) => json(200, { file, state })).catch(() => json(500, { error: 'read failed' }));
      return true;
    }
    if (req.method === 'POST') {
      deps.readBody().then(async (body) => {
        if (body.length > STATE_MAX_BYTES + 1024) { json(413, { error: 'state too large' }); return; }
        let parsed: { file?: unknown; state?: unknown };
        try { parsed = JSON.parse(body); } catch { json(400, { error: 'invalid body' }); return; }
        if (typeof parsed.file !== 'string') { json(400, { error: 'file required' }); return; }
        const ok = await writeState(item.root!, parsed.file, parsed.state);
        if (!ok) { json(400, { error: 'bad file or state too large' }); return; }
        json(200, { ok: true });
      }).catch(() => json(500, { error: 'write failed' }));
      return true;
    }
  }
  void store;
  json(405, { error: 'method not allowed' });
  return true;
}

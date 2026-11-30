import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttp, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ViewerStore } from './store.js';
import { ViewerService } from './service.js';
import { serveContent } from './content.js';
import { CanvasWatcher, canvasRel, statePath, withRuntime, writeState, readState } from './canvas.js';

/**
 * `ttym canvas`: a directory as the pane's page. The tab model (one canvas per session, made if missing),
 * the runtime every served page carries, the watcher's batches, and the state file staying inside the canvas.
 */

let dir = '';
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'ttym-canvas-'))); });
afterEach(() => { try { rmSync(dir, { recursive: true }); } catch {} });

describe('canvas tab', () => {
  it('makes the directory and a first page, one canvas per session, the same one again is a reload', async () => {
    const store = new ViewerStore(dir);
    const service = new ViewerService(store);
    const a = join(dir, 'a');
    const r1 = await service.openCanvas(1, a);
    expect(r1).toMatchObject({ ok: true, created: true });
    if (!r1.ok) return;
    expect(existsSync(join(a, 'index.html'))).toBe(true);
    expect(r1.item).toMatchObject({ kind: 'dir', renderer: 'canvas', canvas: true, scope: 'tree', root: a, rev: 1 });
    expect(r1.state.lastOpen).toMatchObject({ itemId: r1.item.id, presentation: 'pane' });

    const again = await service.openCanvas(1, a);
    expect(again.ok && again.item.id === r1.item.id && again.item.rev === 2 && !again.created).toBe(true);

    writeFileSync(join(dir, 'x.md'), '# x');
    await service.open(1, [join(dir, 'x.md')]);
    const b = await service.openCanvas(1, join(dir, 'b'));
    expect(b.ok).toBe(true);
    const items = store.get(1)!.items;
    expect(items.filter((i) => i.canvas).map((i) => i.target)).toEqual([join(dir, 'b')]); // the old canvas went
    expect(items.some((i) => i.name === 'x.md')).toBe(true);                               // other tabs stay
    expect(service.canvasOf(1)?.target).toBe(join(dir, 'b'));
    expect(await service.openCanvas(1, 'rel/path')).toEqual({ ok: false, error: 'path must be absolute: rel/path' });
  });

  it('names changed files on the tab without bringing it forward', async () => {
    const store = new ViewerStore(dir);
    const service = new ViewerService(store);
    const r = await service.openCanvas(1, join(dir, 'c'));
    if (!r.ok) throw new Error('open');
    const before = store.get(1)!;
    service.noteCanvasChange(1, r.item.id, ['index.html', 'cards/a.html']);
    const after = store.get(1)!;
    expect(after.version).toBe(before.version + 1);
    expect(after.lastOpen?.serial).toBe(before.lastOpen?.serial);
    expect(after.items[0]!.changed).toEqual({ seq: 1, files: ['index.html', 'cards/a.html'] });
    service.noteCanvasChange(1, r.item.id, ['b.html']);
    expect(store.get(1)!.items[0]!.changed).toEqual({ seq: 2, files: ['b.html'] });
  });
});

describe('served pages', () => {
  let http: Server;
  let base = '';
  let service: ViewerService;
  beforeEach(async () => {
    const store = new ViewerStore(dir);
    service = new ViewerService(store);
    http = createHttp((req, res) => {
      const item = service.canvasOf(1) ?? store.get(1)?.items[0];
      if (!item) { res.writeHead(404); res.end(); return; }
      void serveContent(req, res, item, decodeURIComponent((req.url ?? '/').slice(1).split('?')[0]!));
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`;
  });
  afterEach(() => new Promise<void>((r) => http.close(() => r())));

  it('a canvas .html carries the runtime before its own scripts; assets and other tabs are served as they are', async () => {
    const c = join(dir, 'page');
    mkdirSync(c, { recursive: true });
    writeFileSync(join(c, 'index.html'), '<html><head><script>window.mine=1</script></head><body>hi</body></html>');
    writeFileSync(join(c, 'card.html'), '<p>card</p>');
    writeFileSync(join(c, 'style.css'), 'body{}');
    await service.openCanvas(1, c);
    const index = await (await fetch(base)).text();
    expect(index.indexOf('data-ttym-canvas')).toBeGreaterThan(-1);
    expect(index.indexOf('data-ttym-canvas')).toBeLessThan(index.indexOf('window.mine'));
    expect(await (await fetch(base + 'card.html')).text()).toMatch(/^<script data-ttym-canvas>.*<p>card<\/p>$/s);
    expect(await (await fetch(base + 'style.css')).text()).toBe('body{}');
  });

  it('a plain directory tab (ttym open dir/) gets no runtime', async () => {
    const d = join(dir, 'site');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'index.html'), '<body>site</body>');
    await service.open(1, [d]);
    expect(await (await fetch(base)).text()).toBe('<body>site</body>');
  });
});

describe('runtime placement', () => {
  it('goes right after <head>, else before <body>, else first', () => {
    expect(withRuntime('<html><head lang="x"><title>t</title></head><body></body></html>')).toMatch(/<head lang="x"><script data-ttym-canvas>.*<\/script><title>t<\/title><\/head>/s);
    expect(withRuntime('<body>x</body>')).toMatch(/^<script data-ttym-canvas>.*<\/script><body>x<\/body>$/s);
    expect(withRuntime('<p>x</p>')).toMatch(/^<script data-ttym-canvas>.*<\/script><p>x<\/p>$/s);
  });
});

describe('state file', () => {
  it('stays inside the canvas: one file per page, no climbing out', async () => {
    expect(canvasRel('a/../b.html')).toBeNull();
    expect(canvasRel('./a//b.html')).toBe('a/b.html');
    expect(statePath(dir, '../x.html')).toBeNull();
    expect(statePath(dir, 'plan/a.html')).toBe(join(dir, '.ttym-state', 'plan__a.html.json'));
    expect(await writeState(dir, 'index.html', { picked: [1, 3] })).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, '.ttym-state', 'index.html.json'), 'utf8'))).toEqual({ picked: [1, 3] });
    expect(await readState(dir, 'index.html')).toEqual({ picked: [1, 3] });
    expect(await readState(dir, 'other.html')).toBeNull();
    expect(await writeState(dir, '../../etc/x', {})).toBe(false);
    expect(await writeState(dir, 'big.html', 'x'.repeat(300 * 1024))).toBe(false);
  });
});

describe('watcher', () => {
  it('reports a batch of changed files once, and nothing for the state directory or dot-files', async () => {
    const got: Array<{ key: string; files: string[] }> = [];
    const w = new CanvasWatcher((key, files) => got.push({ key, files: files.sort() }), 80);
    w.reconcile(new Map([['1:x', dir]]));
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(join(dir, 'index.html'), 'a');
    writeFileSync(join(dir, 'b.html'), 'b');
    mkdirSync(join(dir, '.ttym-state'), { recursive: true });
    writeFileSync(join(dir, '.ttym-state', 'index.html.json'), '{}');
    writeFileSync(join(dir, '.swap'), 'x');
    await new Promise((r) => setTimeout(r, 400));
    expect(got.length).toBeGreaterThanOrEqual(1);
    const all = new Set(got.flatMap((g) => g.files));
    expect(all.has('index.html') && all.has('b.html')).toBe(true);
    expect([...all].some((f) => f.startsWith('.'))).toBe(false);
    expect(got.every((g) => g.key === '1:x')).toBe(true);
    w.reconcile(new Map());
    const n = got.length;
    writeFileSync(join(dir, 'index.html'), 'c');
    await new Promise((r) => setTimeout(r, 300));
    expect(got.length).toBe(n); // stopped
    w.stop();
  });
});

describe('runtime source', () => {
  it('parses as a script (what the page runs)', () => {
    const m = /<script data-ttym-canvas>([\s\S]*)<\/script>/.exec(withRuntime('<p>x</p>'));
    expect(() => new Function(m![1]!)).not.toThrow();
  });
});

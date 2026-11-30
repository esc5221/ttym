/**
 * Canvas: a directory the agent writes HTML into, shown as the pane's page (`ttym canvas <dir>`).
 *
 * The layout lives in the files, not in commands. `index.html` is the page; `<ttym-chat>` in it marks where
 * the conversation goes; any other .html in the directory can be linked from what the agent says and is drawn
 * as a card at that point of the conversation. This module holds the server's half:
 *
 *   - the runtime script put into every .html it serves for a canvas (what the page tells the web app, and
 *     what the person picks or quotes going back to the agent's input),
 *   - the page a new canvas starts with,
 *   - the watcher that turns file changes into a push naming the changed files,
 *   - the state file a page may keep (`ttym.save(...)` → `<dir>/.ttym-state/<file>.json`).
 */
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, stat, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

/** Where a page's saved state goes, inside the canvas directory. Dot-named: the watcher and the listing skip it. */
export const STATE_DIR = '.ttym-state';

/** A path relative to the canvas, as the page and the agent name it; null when it climbs out or is empty. */
export function canvasRel(rel: string): string | null {
  const parts = rel.split('/').filter((p) => p && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

/** The state file for one page of a canvas. */
export function statePath(dir: string, rel: string): string | null {
  const clean = canvasRel(rel);
  if (!clean) return null;
  return join(dir, STATE_DIR, clean.replace(/\//g, '__') + '.json');
}

export async function readState(dir: string, rel: string): Promise<unknown> {
  const p = statePath(dir, rel);
  if (!p) return null;
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; }
}

export const STATE_MAX_BYTES = 256 * 1024;

export async function writeState(dir: string, rel: string, state: unknown): Promise<boolean> {
  const p = statePath(dir, rel);
  if (!p) return false;
  const body = JSON.stringify(state ?? null, null, 2);
  if (body.length > STATE_MAX_BYTES) return false;
  await mkdir(join(dir, STATE_DIR), { recursive: true });
  const tmp = `${p}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, p);
  return true;
}

/** The page a canvas starts with when its directory has none: says what the directory is for, holds the conversation. */
export const STARTER_INDEX = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>canvas</title>
<style>
  :root { color-scheme: light dark; --bg: #fbfaf8; --tx: #1f1d1a; --dim: #6b665e; --line: #e4e0d8; }
  @media (prefers-color-scheme: dark) { :root { --bg: #17161a; --tx: #ece9e4; --dim: #9a958c; --line: #2c2a30; } }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--tx); font: 15px/1.6 -apple-system, "Apple SD Gothic Neo", "Pretendard", system-ui, sans-serif; }
  .wrap { display: grid; grid-template-columns: minmax(0, 1fr) minmax(340px, 38%); height: 100%; }
  main { overflow: auto; padding: 32px 40px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: var(--dim); max-width: 60ch; }
  ttym-chat { border-left: 1px solid var(--line); }
  @media (max-width: 760px) { .wrap { grid-template-columns: 1fr; grid-template-rows: 1fr 55%; } ttym-chat { border-left: 0; border-top: 1px solid var(--line); } }
</style>
</head>
<body>
<div class="wrap">
  <main>
    <h1>빈 canvas</h1>
    <p>에이전트가 이 폴더의 index.html을 고치면 이 자리가 바뀝니다. 대화는 오른쪽 칸(&lt;ttym-chat&gt;)에 있습니다.</p>
  </main>
  <ttym-chat></ttym-chat>
</div>
</body>
</html>
`;

/**
 * Runs inside every canvas page (a sandboxed frame, no same origin): it can only talk to the web app by
 * postMessage, and the web app checks that a message comes from one of its own frames.
 *
 *   page → app   ttym:hello {file}             once loaded; the app answers ttym:here {state, picks, scrollY}
 *                ttym:slots {slots, vw, vh}    where each <ttym-chat> is, in the frame's viewport
 *                ttym:size {h}                 the document's height (a card sizes its frame to it)
 *                ttym:scroll {y}               to restore the position when the page is reloaded
 *                ttym:draft {text}             into the agent's input (not sent; the person sends)
 *                ttym:save {state}             kept in <dir>/.ttym-state/<file>.json, handed back on hello
 *                ttym:picks {picks}            which [data-ttym-send] is picked per group → <file>#picks.json
 *                ttym:undraft {text}           take a text back out of the draft (a pick undone or swapped)
 *
 * What the page gets: `<ttym-chat>` holds its box; `[data-ttym-send]` puts its value (or its text) into the
 * input; `form[data-ttym-form]` puts its fields; selecting text offers to quote it with where it came from;
 * `window.ttym` = { send(text), save(state), state, file }.
 */
export const CANVAS_RUNTIME = `(() => {
  if (window.__ttymCanvas) return; window.__ttymCanvas = true;
  const post = (m) => { try { parent.postMessage(m, '*'); } catch (e) {} };
  const file = decodeURIComponent((location.pathname.match(/^\\/view\\/[a-f0-9]{32}\\/(.*)$/) || [, 'index.html'])[1] || 'index.html');
  const api = { file, state: null, send: (t) => post({ type: 'ttym:draft', text: String(t) }), save: (s) => { api.state = s; post({ type: 'ttym:save', file, state: s }); } };
  window.ttym = api;
  const css = document.createElement('style');
  css.textContent = 'ttym-chat{display:block;min-height:320px;min-width:0}'
    + '.ttym-quote{position:fixed;z-index:2147483647;font:13px/1 -apple-system,system-ui,sans-serif;padding:7px 10px;border-radius:8px;border:0;'
    + 'background:#2f2b26;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer}'
    + '[data-ttym-send][data-ttym-picked]{outline:2px solid #2f6fe0 !important;outline-offset:1px}'
    + '[data-ttym-send][data-ttym-picked]::before{content:"✓ "}';
  (document.head || document.documentElement).appendChild(css);

  // How tall the content is, not the document: a page with height:100% or min-height:100vh is as tall as its frame,
  // and a card sized to that never shrinks. The lowest bottom edge of what the body holds, plus the body's margin.
  const contentHeight = () => {
    const b = document.body;
    if (!b) return 0;
    let bottom = 0;
    for (const el of Array.from(b.children)) {
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.classList.contains('ttym-quote')) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const mb = parseFloat(getComputedStyle(el).marginBottom) || 0;
      bottom = Math.max(bottom, r.bottom + scrollY + mb);
    }
    const cs = getComputedStyle(b);
    return Math.ceil(bottom + (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.marginBottom) || 0));
  };
  // Picks: a [data-ttym-send] button pressed stays marked, one per group (data-ttym-group, else its parent). Picking
  // another in the group swaps the text in the draft; pressing the picked one again takes it back out. Kept per page
  // (<dir>/.ttym-state/<file>#picks.json) so a reload, or the agent rewriting the page, keeps the marks.
  let picks = {};
  const textOf = (btn) => { const v = btn.getAttribute('data-ttym-send'); return v && v !== 'true' ? v : (btn.innerText || btn.textContent || '').trim(); };
  const groupOf = (btn) => btn.closest('[data-ttym-group]') || btn.parentElement || document.body;
  const groupKey = (g) => {
    const named = g.getAttribute && g.getAttribute('data-ttym-group');
    if (named && named !== 'true') return named;
    const owner = g.closest('[id]');
    const scope = owner || document.body;
    const groups = [];
    for (const b of Array.from(scope.querySelectorAll('[data-ttym-send]'))) { const gg = groupOf(b); if (!groups.includes(gg)) groups.push(gg); }
    return (owner ? owner.id : '') + ':' + groups.indexOf(g);
  };
  const applyPicks = () => {
    for (const b of Array.from(document.querySelectorAll('[data-ttym-send]'))) {
      const on = picks[groupKey(groupOf(b))] === textOf(b);
      if (on !== b.hasAttribute('data-ttym-picked')) { if (on) b.setAttribute('data-ttym-picked', ''); else b.removeAttribute('data-ttym-picked'); }
      const pressed = on ? 'true' : 'false';
      if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
    }
  };
  api.picks = () => Object.assign({}, picks);

  let raf = 0;
  const report = () => {
    raf = 0;
    applyPicks();
    const slots = Array.from(document.querySelectorAll('ttym-chat')).map((el, i) => {
      const r = el.getBoundingClientRect();
      return { i, x: r.left, y: r.top, w: r.width, h: r.height };
    });
    post({ type: 'ttym:slots', slots, vw: innerWidth, vh: innerHeight });
    post({ type: 'ttym:size', h: contentHeight() });
  };
  const soon = () => { if (!raf) raf = requestAnimationFrame(report); };
  let scrollT = 0;
  addEventListener('scroll', () => { soon(); clearTimeout(scrollT); scrollT = setTimeout(() => post({ type: 'ttym:scroll', y: scrollY }), 150); }, { passive: true, capture: true });
  addEventListener('resize', soon);
  const start = () => {
    try { new ResizeObserver(soon).observe(document.documentElement); } catch (e) {}
    try { new MutationObserver(soon).observe(document.documentElement, { subtree: true, childList: true, attributes: true }); } catch (e) {}
    post({ type: 'ttym:hello', file });
    soon();
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', start); else start();
  addEventListener('load', soon);

  addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type !== 'ttym:here') return;
    api.state = m.state === undefined ? null : m.state;
    picks = m.picks && typeof m.picks === 'object' ? m.picks : {};
    applyPicks();
    if (typeof m.scrollY === 'number' && m.scrollY > 0) scrollTo(0, m.scrollY);
    try { dispatchEvent(new CustomEvent('ttym:ready', { detail: { state: api.state } })); } catch (e) {}
  });

  // Where a piece of the page is: the nearest id (or data-ttym-anchor) above it.
  const where = (node) => {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    while (el && el !== document.body) {
      const a = el.getAttribute && (el.getAttribute('data-ttym-anchor') || el.id);
      if (a) return file + '#' + a;
      el = el.parentElement;
    }
    return file;
  };

  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('[data-ttym-send]');
    if (!btn) return;
    e.preventDefault();
    const k = groupKey(groupOf(btn));
    const t = textOf(btn);
    if (picks[k] === t) { delete picks[k]; post({ type: 'ttym:undraft', text: t }); }
    else {
      if (picks[k]) post({ type: 'ttym:undraft', text: picks[k] });
      picks[k] = t;
      api.send(t);
    }
    applyPicks();
    post({ type: 'ttym:picks', file, picks });
  });
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form || !form.matches || !form.matches('form[data-ttym-form]')) return;
    e.preventDefault();
    const title = form.getAttribute('data-ttym-form');
    const lines = [];
    if (title && title !== 'true') lines.push('[' + title + ']');
    for (const [k, v] of new FormData(form).entries()) if (String(v).trim()) lines.push(k + ': ' + String(v).trim());
    if (lines.length) api.send(lines.join('\\n'));
  });

  // Quote a selection into the input, with where it came from.
  let chip = null;
  const drop = () => { if (chip) { chip.remove(); chip = null; } };
  document.addEventListener('mouseup', () => setTimeout(() => {
    const sel = getSelection();
    const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
    drop();
    if (!text || text.length > 4000) return;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    chip = document.createElement('button');
    chip.className = 'ttym-quote';
    chip.textContent = '입력칸에 인용';
    chip.style.left = Math.max(8, Math.min(innerWidth - 120, r.left)) + 'px';
    chip.style.top = (r.bottom + 8 > innerHeight - 40 ? Math.max(8, r.top - 40) : r.bottom + 8) + 'px';
    const from = where(sel.anchorNode);
    chip.addEventListener('mousedown', (ev) => ev.preventDefault());
    chip.addEventListener('click', () => { api.send('[' + from + '] "' + text.replace(/\\s+/g, ' ') + '"\\n'); drop(); sel.removeAllRanges(); });
    document.body.appendChild(chip);
  }, 0));
  document.addEventListener('mousedown', (e) => { if (chip && e.target !== chip) drop(); });
})();`;

/** The served page: the runtime goes in right after <head> (else before <body>, else first), so it runs before the page's own scripts. */
export function withRuntime(html: string): string {
  const tag = `<script data-ttym-canvas>${CANVAS_RUNTIME}</script>`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) { const at = head.index + head[0].length; return html.slice(0, at) + tag + html.slice(at); }
  const body = html.search(/<body[\s>]/i);
  if (body !== -1) return html.slice(0, body) + tag + html.slice(body);
  return tag + html;
}

/** Creates the directory (and its first page) if needed. */
export async function prepareCanvasDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  try { await stat(join(dir, 'index.html')); } catch { await writeFile(join(dir, 'index.html'), STARTER_INDEX); }
}

/** Ignored by the watcher: dot-names (the state directory, editor swap files) and things nobody serves. */
function ignored(rel: string): boolean {
  return rel.split('/').some((p) => p.startsWith('.') || p === 'node_modules') || /~$|\.swp$|\.tmp$/.test(rel);
}

/**
 * One fs.watch per canvas directory. Changes are gathered for a short moment (an editor writes a file in
 * several steps; an agent may write three files in a row) and then reported once.
 */
export class CanvasWatcher {
  private watchers = new Map<string, { dir: string; w: FSWatcher; pending: Set<string>; timer: ReturnType<typeof setTimeout> | null }>();

  constructor(private readonly onChange: (key: string, files: string[]) => void, private readonly delayMs = 120) {}

  /** `wanted`: key → directory. Starts the missing watches, stops the ones no longer wanted. */
  reconcile(wanted: Map<string, string>): void {
    for (const [key, entry] of this.watchers) {
      if (wanted.get(key) === entry.dir) continue;
      this.stopOne(key);
    }
    for (const [key, dir] of wanted) {
      if (this.watchers.has(key)) continue;
      let w: FSWatcher;
      try { w = watch(dir, { recursive: true }); } catch { continue; }
      const entry = { dir, w, pending: new Set<string>(), timer: null as ReturnType<typeof setTimeout> | null };
      w.on('change', (_type, name) => {
        const rel = typeof name === 'string' ? name : name ? String(name) : '';
        if (!rel || ignored(rel)) return;
        entry.pending.add(rel.split(/[\\/]/).join('/'));
        if (entry.timer) return;
        entry.timer = setTimeout(() => {
          entry.timer = null;
          const files = [...entry.pending];
          entry.pending.clear();
          if (files.length) this.onChange(key, files);
        }, this.delayMs);
      });
      w.on('error', () => this.stopOne(key));
      this.watchers.set(key, entry);
    }
  }

  private stopOne(key: string): void {
    const entry = this.watchers.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    try { entry.w.close(); } catch {}
    this.watchers.delete(key);
  }

  stop(): void {
    for (const key of [...this.watchers.keys()]) this.stopOne(key);
  }
}

import * as api from '@ttym/api';
import type { ViewItem } from '@ttym/api';
import { API_BASE } from '../../app-shared.js';
import { handToComposer, takeFromComposer } from '../../reader/composerStore.js';
import { viewUrl } from '../content.js';

/**
 * What a page in a frame may say to the web app (canvas runtime, server/src/viewer/canvas.ts), and the
 * review-html pages' own protocol (bp:*), answered the same way: text goes into the session's input as a draft.
 * A message counts only when it comes from a frame inside `box` — pages are sandboxed and their origin is "null",
 * so the frame itself is the identity.
 */
/** What the page looks like where it put <ttym-chat> (canvas runtime `lookOf`). */
export interface ChatLook { bg: string; color: string; font: string; fontSize: string | null; theme: string | null; accent: string | null }
export interface ChatSlot { x: number; y: number; w: number; h: number; look?: ChatLook }

export interface BridgeHandlers {
  /** <ttym-chat> boxes of the page frame, in that frame's viewport. */
  onSlots?: (frame: HTMLIFrameElement, slots: ChatSlot[]) => void;
  /** A frame's page (re)loaded and said hello. */
  onHello?: (frame: HTMLIFrameElement) => void;
  /** The document height of a frame (cards size to it). */
  onSize?: (frame: HTMLIFrameElement, h: number) => void;
}

/** Scroll positions per canvas page, kept across reloads of that page for as long as this tab lives. */
const scrolls = new Map<string, number>();

export function bridgeFrames(box: HTMLElement, sid: number, item: ViewItem | null, handlers: BridgeHandlers = {}): () => void {
  const onMessage = (e: MessageEvent) => {
    const src = e.source as Window | null;
    if (!src) return;
    const frame = Array.from(box.querySelectorAll('iframe')).find((f) => f.contentWindow === src);
    if (!frame) return;
    const m = (e.data ?? {}) as Record<string, unknown>;
    const file = frame.dataset.canvasFile ?? '';
    const key = `${sid}:${item?.id ?? ''}:${file}`;
    const reply = (msg: unknown) => { try { src.postMessage(msg, '*'); } catch {} };
    switch (m.type) {
      case 'ttym:hello': {
        handlers.onHello?.(frame);
        if (!item?.canvas) { reply({ type: 'ttym:here', state: null }); break; }
        const get = (f: string) => fetch(`${API_BASE}/api/sessions/${sid}/canvas/state?file=${encodeURIComponent(f)}`)
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const page = file || 'index.html';
        Promise.all([get(page), get(`${page}#picks`)])
          .then(([body, picks]) => reply({ type: 'ttym:here', state: body?.state ?? null, picks: picks?.state ?? {}, scrollY: scrolls.get(key) ?? 0 }));
        break;
      }
      case 'ttym:picks':
        if (!item?.canvas) break;
        fetch(`${API_BASE}/api/sessions/${sid}/canvas/state`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: `${file || 'index.html'}#picks`, state: m.picks ?? {} }),
        }).catch(() => {});
        break;
      case 'ttym:undraft': if (typeof m.text === 'string') takeFromComposer(sid, m.text); break;
      case 'ttym:slots': handlers.onSlots?.(frame, Array.isArray(m.slots) ? (m.slots as ChatSlot[]) : []); break;
      case 'ttym:submit': if (typeof m.text === 'string' && m.text.trim()) void api.submitToSession(API_BASE, sid, m.text, 'cr').catch(() => {}); break;
      case 'ttym:size': if (typeof m.h === 'number') handlers.onSize?.(frame, m.h); break;
      case 'ttym:scroll': if (typeof m.y === 'number') scrolls.set(key, m.y); break;
      case 'ttym:draft': if (typeof m.text === 'string') handToAgent(sid, m.text); break;
      case 'ttym:save':
        if (!item?.canvas) break;
        fetch(`${API_BASE}/api/sessions/${sid}/canvas/state`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: file || 'index.html', state: m.state ?? null }),
        }).catch(() => {});
        break;
      // review-html (review.js): it says hello, we say we are here, it hands over the result.
      case 'bp:hello': reply({ type: 'bp:here' }); break;
      case 'bp:compose':
        if (typeof m.text === 'string') { handToAgent(sid, m.text); reply({ type: 'bp:compose-ok' }); }
        else reply({ type: 'bp:compose-fail' });
        break;
    }
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

/** Into the input as a draft: the web field when it is on screen, the agent's own prompt otherwise. Never sent. */
export function handToAgent(sid: number, text: string): void {
  handToComposer(sid, text, (t) => api.submitToSession(API_BASE, sid, t, 'none'));
}

/**
 * The canvas file a link or a path in the agent's words names, relative to the canvas directory; null when it
 * names something else. Accepts `compare.html`, `./plan/a.html`, `<canvas dir name>/a.html` and the absolute path.
 */
export function canvasFileFor(item: ViewItem, raw: string): string | null {
  let t = raw.trim().replace(/^<|>$/g, '').replace(/^`|`$/g, '');
  if (!t || /^[a-z]+:/i.test(t)) return null;
  t = t.split('#')[0]!.split('?')[0]!;
  try { t = decodeURIComponent(t); } catch {}
  if (!/\.html?$/i.test(t)) return null;
  const root = item.target.replace(/\/+$/, '');
  if (t.startsWith('/')) {
    if (!t.startsWith(root + '/')) return null;
    t = t.slice(root.length + 1);
  } else {
    t = t.replace(/^\.\//, '');
    const base = root.split('/').pop();
    if (base && t.startsWith(base + '/')) t = t.slice(base.length + 1);
  }
  const parts = t.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) return null;
  return parts.join('/');
}

export function canvasFileUrl(item: ViewItem, rel: string, bust?: number): string {
  return viewUrl(item, rel) + (bust ? `?r=${bust}` : '');
}

export const FRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-downloads allow-modals';

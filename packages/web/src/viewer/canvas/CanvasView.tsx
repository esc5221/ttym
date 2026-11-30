import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewItem } from '@ttym/api';
import { getHost } from '@ttym/ui';
import { WorkspaceSessionsContext } from '../../workspace/session-context.js';
import { useReader } from '../../reader/useReader.js';
import { Body, LiveMessage, Working } from '../../reader/ReaderView.js';
import { WebComposer } from '../../reader/WebComposer.js';
import { pendingMessages, turnStartedAt } from '../../reader/model.js';
import { refLinkHandlers } from '../../reader/ref-links.js';
import { bridgeFrames, canvasFileFor, canvasFileUrl, FRAME_SANDBOX, type ChatLook, type ChatSlot } from './bridge.js';
import '../../reader/reader.css';
import './canvas.css';

/** The field with nothing read from the screen: empty, ours from the first key. */
const EMPTY_PROMPT: Extract<NonNullable<ReturnType<typeof useReader>['dock']>['view'], { kind: 'prompt' }> = { kind: 'prompt', lines: [], caret: null, status: [] };

/** Files whose change means the whole page must load again (anything that is not one card's own .html). */
function pageReloadNeeded(files: string[], cardFiles: Set<string>): boolean {
  return files.some((f) => f === 'index.html' || !/\.html?$/i.test(f) || !cardFiles.has(f));
}

// ── The conversation panel: where it sits and how big, per canvas, in this browser ─────────────────────────────
//
// The page proposes a place (<ttym-chat>); the person may move it (to the right, the bottom, a floating window),
// drag its edge, fold it down to its input, or hide it. Kept per canvas directory in localStorage: a reload, or the
// agent rewriting the page, leaves the panel where the person put it.

type Mode = 'page' | 'right' | 'bottom' | 'float';
interface Panel {
  mode?: Mode;
  /** Size overrides, per mode (absent = what the page or the default says). */
  pageW?: number; pageH?: number; w?: number; h?: number;
  fx?: number; fy?: number; fw?: number; fh?: number;
  collapsed?: boolean;
  hidden?: boolean;
}
const MODES: Array<{ m: Mode; label: string; title: string }> = [
  { m: 'page', label: '자리', title: '페이지가 정한 자리 (<ttym-chat>)' },
  { m: 'right', label: '오른쪽', title: '오른쪽 칸' },
  { m: 'bottom', label: '아래', title: '아래 칸' },
  { m: 'float', label: '창', title: '떠 있는 창 (머리줄을 끌어 옮기기)' },
];
const panelKey = (item: ViewItem) => `ttym-canvas-panel:${item.target}`;
function readPanel(item: ViewItem): Panel {
  try { return JSON.parse(localStorage.getItem(panelKey(item)) ?? '{}') as Panel; } catch { return {}; }
}
function usePanel(item: ViewItem): [Panel, (patch: Partial<Panel> | ((p: Panel) => Partial<Panel>)) => void] {
  const [panel, setPanel] = useState<Panel>(() => readPanel(item));
  useEffect(() => setPanel(readPanel(item)), [item.target]);
  const update = useCallback((patch: Partial<Panel> | ((p: Panel) => Partial<Panel>)) => {
    setPanel((cur) => {
      const next = { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) };
      for (const k of Object.keys(next) as Array<keyof Panel>) if (next[k] === undefined) delete next[k];
      try { localStorage.setItem(panelKey(item), JSON.stringify(next)); } catch {}
      return next;
    });
  }, [item.target]);
  return [panel, update];
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
type Rect = { x: number; y: number; w: number; h: number };
type Edge = 'left' | 'top' | 'corner';

/** Where the panel goes in a root of `W`×`H`, and which edge resizes it; `inset` is what the page frame gives up. */
function layout(panel: Panel, slot: ChatSlot | null, W: number, H: number): { mode: Mode; rect: Rect; edge: Edge; inset: { right?: number; bottom?: number }; sideways?: boolean } {
  let mode: Mode = panel.mode ?? (slot ? 'page' : 'right');
  if (mode === 'page' && !slot) mode = 'right';
  if (mode === 'page' && slot) {
    const sideways = slot.x > W * 0.3 || slot.h >= slot.w;
    if (sideways) {
      const w = clamp(panel.pageW ?? slot.w, 260, Math.max(260, W - 60));
      return { mode, rect: { x: slot.x + slot.w - w, y: slot.y, w, h: slot.h }, edge: 'left', inset: {}, sideways: true };
    }
    const h = clamp(panel.pageH ?? slot.h, 160, Math.max(160, H - 40));
    return { mode, rect: { x: slot.x, y: slot.y + slot.h - h, w: slot.w, h }, edge: 'top', inset: {}, sideways: false };
  }
  if (mode === 'bottom') {
    const h = clamp(panel.h ?? H * 0.45, 160, Math.max(160, H - 80));
    return { mode, rect: { x: 0, y: H - h, w: W, h }, edge: 'top', inset: { bottom: h } };
  }
  if (mode === 'float') {
    const w = clamp(panel.fw ?? 440, 280, Math.max(280, W - 16));
    const h = clamp(panel.fh ?? Math.min(560, H - 32), 200, Math.max(200, H - 16));
    const x = clamp(panel.fx ?? W - w - 16, 0, Math.max(0, W - w));
    const y = clamp(panel.fy ?? H - h - 16, 0, Math.max(0, H - h));
    return { mode, rect: { x, y, w, h }, edge: 'corner', inset: {} };
  }
  const w = clamp(panel.w ?? Math.min(420, W * 0.42), 260, Math.max(260, W - 120));
  return { mode: 'right', rect: { x: W - w, y: 0, w, h: H }, edge: 'left', inset: { right: w } };
}

// ── The conversation's look, from the page ──────────────────────────────────────────────────────────────────────

function rgbOf(c: string): [number, number, number] | null {
  const m = /rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/.exec(c);
  if (m) return [+m[1]!, +m[2]!, +m[3]!];
  const h = /^#([0-9a-f]{6})$/i.exec(c.trim());
  return h ? [parseInt(h[1]!.slice(0, 2), 16), parseInt(h[1]!.slice(2, 4), 16), parseInt(h[1]!.slice(4, 6), 16)] : null;
}
const lightness = (rgb: [number, number, number]) => (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;

/**
 * The app's colour tokens, redefined for the panel so the conversation matches the page around it: its background
 * and text colour at the <ttym-chat> spot, its font. `theme`, `font-size`, `accent` on the element win.
 */
function lookStyle(look: ChatLook | undefined): React.CSSProperties {
  if (!look) return {};
  const pageRgb = rgbOf(look.bg);
  const dark = look.theme === 'dark' ? true : look.theme === 'light' ? false : pageRgb ? lightness(pageRgb) < 0.5 : false;
  const themed = look.theme === 'dark' || look.theme === 'light';
  const bg = themed ? (dark ? '#1e1d21' : '#ffffff') : look.bg;
  const fg = themed ? (dark ? '#ece9e3' : '#1d1b18') : look.color;
  const mix = (pct: number) => `color-mix(in srgb, ${fg} ${pct}%, ${bg})`;
  const size = look.fontSize ? parseFloat(look.fontSize) : NaN;
  return {
    ['--bg0' as string]: bg, ['--bg1' as string]: mix(5), ['--bg2' as string]: mix(9),
    ['--text' as string]: fg, ['--text-soft' as string]: mix(78), ['--text-dim' as string]: mix(55),
    // The input box draws in the terminal's colours (reader.css .rd-wc-box); here it takes the page's.
    ['--term-bg' as string]: mix(3), ['--term-fg' as string]: fg,
    ['--line' as string]: mix(14), ['--line-strong' as string]: mix(24),
    ['--accent' as string]: look.accent || (dark ? '#7aa2ff' : '#2f5fd0'),
    ...(look.font ? { ['--sans' as string]: look.font } : null),
    ...(Number.isFinite(size) ? { ['--cv-fs' as string]: `${clamp(size, 10, 22)}px` } : null),
    colorScheme: dark ? 'dark' : 'light',
  };
}

/**
 * A canvas tab: `index.html` of the canvas directory as the page, and the conversation in a panel — where the page
 * put its <ttym-chat> (following its scroll), or wherever the person moved it.
 *
 * The page stays a sandboxed frame; the conversation is this app's own reader and input, so nothing of ttym is
 * handed to the page. Changed files reload alone: the page when index.html (or an asset) changed, a card when its file did.
 */
export function CanvasView({ sid, item }: { sid: number; item: ViewItem }) {
  const ctx = useContext(WorkspaceSessionsContext);
  const box = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLIFrameElement>(null);
  const [slot, setSlot] = useState<ChatSlot | null | undefined>(undefined);
  const [pageBust, setPageBust] = useState(0);
  const seen = useRef(item.changed?.seq ?? 0);
  const [panel, setPanel] = usePanel(item);
  const [size, setSize] = useState({ W: 0, H: 0 });
  const [big, setBig] = useState<string | null>(null);
  const [pageHello, setPageHello] = useState(0);
  const [latest, setLatest] = useState<string | null>(null);
  const [seenLatest, setSeenLatest] = useState<string | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ W: el.clientWidth, H: el.clientHeight }));
    ro.observe(el);
    setSize({ W: el.clientWidth, H: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // A page that never reports (it failed to load, or the runtime could not run) still gets the conversation.
  useEffect(() => {
    if (slot !== undefined) return;
    const t = setTimeout(() => setSlot((s) => (s === undefined ? null : s)), 2500);
    return () => clearTimeout(t);
  }, [slot, pageBust]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    return bridgeFrames(el, sid, item, {
      // While the chat is elsewhere the page hides its <ttym-chat> (0×0): the last real box stays, for its look and
      // for where a folded panel sits.
      onSlots: (frame, slots) => {
        if (frame !== page.current) return;
        const s0 = slots[0] ?? null;
        if (s0 && (s0.w < 2 || s0.h < 2)) { setSlot((cur) => (cur ? { ...cur, look: s0.look ?? cur.look } : cur)); return; }
        setSlot(s0);
      },
      onHello: (frame) => { if (frame === page.current) setPageHello((n) => n + 1); },
      onSize: (frame, h) => { if (frame !== page.current && !frame.closest('.cv-big')) frame.style.height = `${Math.max(80, Math.min(h, 720))}px`; },
    });
  }, [sid, item.id, item.canvas]);

  // A card asks to be shown big (its ⤢); Esc puts it back.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onBig = (e: Event) => setBig((e as CustomEvent<string>).detail);
    el.addEventListener('cv-enlarge', onBig);
    return () => el.removeEventListener('cv-enlarge', onBig);
  }, []);
  useEffect(() => {
    if (!big) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setBig(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [big]);

  // Changed files: cards reload in CanvasChat; the page reloads here when its own file or a shared asset changed.
  const cards = useRef(new Set<string>());
  useEffect(() => {
    const ch = item.changed;
    if (!ch || ch.seq === seen.current) return;
    seen.current = ch.seq;
    if (pageReloadNeeded(ch.files, cards.current)) setPageBust(ch.seq);
  }, [item.changed?.seq]);

  // Dragging an edge or the floating window's bar. A shield over everything keeps the frames from eating the pointer.
  const [drag, setDrag] = useState<{ kind: Edge | 'move'; x0: number; y0: number; r: Rect; cursor: string } | null>(null);
  const geo = slot !== undefined && size.W > 0 ? layout(panel, slot, size.W, size.H) : null;
  useEffect(() => {
    if (!drag || !geo) return;
    const onMove = (e: PointerEvent) => {
      const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      const { mode } = geo;
      if (drag.kind === 'move') setPanel({ fx: drag.r.x + dx, fy: drag.r.y + dy });
      else if (drag.kind === 'corner') setPanel({ fw: drag.r.w + dx, fh: drag.r.h + dy });
      else if (drag.kind === 'left') setPanel(mode === 'page' ? { pageW: drag.r.w - dx } : { w: drag.r.w - dx });
      else setPanel(mode === 'page' ? { pageH: drag.r.h - dy } : { h: drag.r.h - dy });
    };
    const onUp = () => setDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  }, [drag, geo?.mode]);
  /** Back to what the page (or the default) says for this mode's size. */
  const resetSize = () => {
    if (!geo) return;
    const m = geo.mode;
    setPanel(m === 'page' ? { pageW: undefined, pageH: undefined } : m === 'right' ? { w: undefined } : m === 'bottom' ? { h: undefined } : { fw: undefined, fh: undefined });
  };
  // A second press on the grip within 350 ms resets the size. (dblclick never arrives: the first press puts the
  // shield over the grip.)
  const lastGripDown = useRef(0);
  const startDrag = (kind: Edge | 'move', cursor: string) => (e: React.PointerEvent) => {
    if (!geo || e.button !== 0) return;
    if (kind === 'move' && (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    if (kind !== 'move') {
      const now = performance.now();
      if (now - lastGripDown.current < 350) { lastGripDown.current = 0; resetSize(); return; }
      lastGripDown.current = now;
    }
    setDrag({ kind, x0: e.clientX, y0: e.clientY, r: geo.rect, cursor });
  };

  const hidden = panel.hidden === true;
  const collapsed = panel.collapsed === true;
  // The page lays itself out around the conversation: in its <ttym-chat> at the dragged size, or without it.
  const placed = geo?.mode === 'page' && !hidden && !collapsed;
  const chatW = placed && geo?.sideways ? panel.pageW : undefined;
  const chatH = placed && geo?.sideways === false ? panel.pageH : undefined;
  useEffect(() => {
    const w = page.current?.contentWindow;
    if (!w || slot === undefined) return;
    try { w.postMessage({ type: 'ttym:chat', placed, w: chatW, h: chatH }, '*'); } catch {}
  }, [placed, chatW, chatH, pageHello, slot === undefined]);
  const unread = (hidden || collapsed) && latest !== null && latest !== seenLatest;
  useEffect(() => { if (!hidden && !collapsed) setSeenLatest(latest); }, [hidden, collapsed, latest]);
  const look = useMemo(() => lookStyle(slot?.look), [JSON.stringify(slot?.look ?? null)]);

  const inset = geo && !hidden && !collapsed ? geo.inset : {};
  const panelStyle: React.CSSProperties | null = geo
    ? collapsed
      ? { left: geo.rect.x, width: geo.rect.w, bottom: size.H - (geo.rect.y + geo.rect.h), maxHeight: geo.rect.h }
      : { left: geo.rect.x, top: geo.rect.y, width: geo.rect.w, height: geo.rect.h }
    : null;
  const resizeCursor = geo?.edge === 'left' ? 'ew-resize' : geo?.edge === 'top' ? 'ns-resize' : 'nwse-resize';

  return (
    <div className="cv-root" ref={box} data-canvas-sid={sid}>
      <iframe
        ref={page}
        className="cv-page"
        data-canvas-file="index.html"
        src={canvasFileUrl(item, 'index.html', pageBust || undefined)}
        title={item.name}
        sandbox={FRAME_SANDBOX}
        referrerPolicy="no-referrer"
        // An iframe does not stretch between left and right like a block; it gets its size spelled out.
        style={{ width: `calc(100% - ${inset.right ?? 0}px)`, height: `calc(100% - ${inset.bottom ?? 0}px)` }}
      />
      {ctx && geo && panelStyle ? (
        <div
          className={`cv-panel cv-m-${geo.mode}${collapsed ? ' cv-collapsed' : ''}`}
          style={{ ...panelStyle, ...look, display: hidden ? 'none' : undefined }}
          data-mode={geo.mode}
        >
          <div className="cv-bar" onPointerDown={geo.mode === 'float' ? startDrag('move', 'move') : undefined}>
            <span className="cv-bar-title">대화{unread ? <span className="cv-dot" title="새 답" /> : null}</span>
            <span className="cv-bar-btns">
              {MODES.filter((x) => x.m !== 'page' || slot).map((x) => (
                <button key={x.m} className={geo.mode === x.m ? 'on' : undefined} title={x.title} onClick={() => setPanel({ mode: x.m })}>{x.label}</button>
              ))}
              <button title={collapsed ? '펴기' : '접기 (입력칸만)'} onClick={() => setPanel({ collapsed: !collapsed })}>{collapsed ? '▴' : '▾'}</button>
              <button title="숨기기" onClick={() => setPanel({ hidden: true })}>×</button>
            </span>
          </div>
          <CanvasChat sid={sid} item={item} cards={cards.current} collapsed={collapsed} onLatest={setLatest} />
          {!collapsed ? (
            <div
              className={`cv-grip cv-grip-${geo.edge}`}
              onPointerDown={startDrag(geo.edge, resizeCursor)}
              title="끌어서 크기 조절 · 두 번 누르면 원래 크기"
            />
          ) : null}
        </div>
      ) : null}
      {ctx && hidden ? (
        <button className="cv-pill" onClick={() => setPanel({ hidden: false })} title="대화 열기">
          대화{unread ? <span className="cv-dot" /> : null}
        </button>
      ) : null}
      {big ? (
        <div className="cv-big">
          <div className="cv-card-bar">
            <span>{big}</span>
            <span className="cv-card-acts">
              <a href={canvasFileUrl(item, big)} target="_blank" rel="noreferrer" title="브라우저 탭으로">↗</a>
              <button onClick={() => setBig(null)} title="닫기 (Esc)">✕</button>
            </span>
          </div>
          <iframe data-canvas-file={big} src={canvasFileUrl(item, big)} sandbox={FRAME_SANDBOX} referrerPolicy="no-referrer" title={big} />
        </div>
      ) : null}
      {drag ? <div className="cv-shield" style={{ cursor: drag.cursor }} /> : null}
    </div>
  );
}

/** Cards folded by the person, per canvas tab and file — a re-render of the reply draws them folded again. */
const foldedCards = new Set<string>();

/**
 * The conversation inside a canvas: the reader's blocks, the web input at the end, and any canvas file the agent
 * names in a reply drawn as a card right after the paragraph that names it. Folded (`collapsed`): the last reply's
 * first line and the input.
 */
function CanvasChat({ sid, item, cards, collapsed, onLatest }: { sid: number; item: ViewItem; cards: Set<string>; collapsed: boolean; onLatest: (id: string | null) => void }) {
  const ctx = useContext(WorkspaceSessionsContext)!;
  const agent = ctx.agentStates[sid];
  const stage = useRef<HTMLDivElement>(null);
  const { transcript, dock, working, live } = useReader(sid, agent, stage, true, undefined, true);
  const state = transcript.state;

  // The input mirrors the agent's prompt as read off the hidden terminal. A garbled screen (viewers of different
  // widths on one pane) keeps the last good reading, as ReaderView does. When nothing can be read at all the field is
  // still there, empty: sending goes through the server, which waits for the agent's prompt and checks the text left
  // it (submit.ts), so a misread screen never takes the input away. Only the agent's own dialog (a permission, a
  // choice) replaces it, since its keys belong to the terminal.
  const garbled = dock?.view?.kind === 'prompt' && dock.view.garbled === true;
  const seenPrompt = dock?.view?.kind === 'prompt' && !garbled ? dock.view : null;
  const lastPrompt = useRef<NonNullable<typeof seenPrompt> | null>(null);
  if (seenPrompt) lastPrompt.current = seenPrompt;
  const dialog = dock?.view?.kind === 'dialog';
  const promptView = dialog ? null : seenPrompt ?? lastPrompt.current ?? EMPTY_PROMPT;
  const known = useMemo(
    () => [...state.blocks.flatMap((b) => (b.kind === 'user' ? [b.text] : [])).slice(-50), ...state.queue.map((q) => q.text)],
    [state.blocks, state.queue],
  );
  const lastReply = useMemo(() => {
    for (let i = state.blocks.length - 1; i >= 0; i--) { const b = state.blocks[i]!; if (b.kind === 'text') return b; }
    return null;
  }, [state.blocks]);
  useEffect(() => onLatest(lastReply?.id ?? null), [lastReply?.id]);

  // Stay at the bottom while the reader is there.
  const scroller = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const toLatest = useCallback(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; stuck.current = true; }, []);
  useLayoutEffect(() => { if (stuck.current) toLatest(); }, [state.blocks, working, live?.text.length, promptView !== null, collapsed]);
  useEffect(() => {
    const el = col.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (stuck.current) toLatest(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [toLatest, collapsed]);
  const onScroll = () => { const el = scroller.current; if (el) stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; };

  // Cards: a canvas .html named in a finished reply (a link, or a path in code) is drawn after the block naming it.
  const bust = useRef(new Map<string, number>());
  useEffect(() => {
    const el = col.current;
    if (!el) return;
    const exists = new Map<string, Promise<boolean>>();
    const check = (rel: string) => {
      let p = exists.get(rel);
      if (!p) { p = fetch(canvasFileUrl(item, rel), { method: 'HEAD' }).then((r) => r.ok, () => false); exists.set(rel, p); }
      return p;
    };
    const linkTo = (a: HTMLAnchorElement, rel: string) => { a.href = canvasFileUrl(item, rel); a.target = '_blank'; };
    const scan = () => {
      for (const md of Array.from(el.querySelectorAll<HTMLElement>('.rd-md:not(.rd-live)'))) {
        const named = Array.from(md.querySelectorAll<HTMLElement>('a[href]:not([data-cv]), :not(pre) > code:not([data-cv])'));
        for (const node of named) {
          node.dataset.cv = '1';
          const raw = node.tagName === 'A' ? node.getAttribute('href') ?? '' : node.textContent ?? '';
          const rel = canvasFileFor(item, raw);
          if (!rel) continue;
          if (node.tagName === 'A') linkTo(node as HTMLAnchorElement, rel);
          // index.html is the page itself, already on screen; its name in a reply stays a link.
          if (rel === 'index.html') continue;
          if (md.querySelector(`[data-cv-card="${CSS.escape(rel)}"]`)) continue;
          const block = (node.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td') as HTMLElement | null) ?? node;
          const anchorBlock = (block.closest('ul, ol, table') as HTMLElement | null) ?? block;
          void check(rel).then((ok) => {
            if (!ok || md.querySelector(`[data-cv-card="${CSS.escape(rel)}"]`) || !anchorBlock.isConnected) return;
            cards.add(rel);
            anchorBlock.after(makeCard(item, rel, bust.current.get(rel)));
          });
        }
      }
    };
    scan();
    const mo = new MutationObserver(scan);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [item.id, item.target, collapsed]);

  // A card's file changed: just that frame loads again.
  const seenSeq = useRef(item.changed?.seq ?? 0);
  useEffect(() => {
    const ch = item.changed;
    if (!ch || ch.seq === seenSeq.current) return;
    seenSeq.current = ch.seq;
    for (const rel of ch.files) {
      bust.current.set(rel, ch.seq);
      const root = stage.current?.closest('.cv-root');
      for (const f of Array.from(root?.querySelectorAll<HTMLIFrameElement>('.cv-card iframe, .cv-big iframe') ?? [])) {
        if (f.dataset.canvasFile === rel) f.src = canvasFileUrl(item, rel, ch.seq);
      }
    }
  }, [item.changed?.seq]);

  const queued = pendingMessages(state);
  const busy = working || dock?.busy === true;
  const input = (
    <div className="rd-flow-dock">
      {promptView ? (
        <WebComposer sid={sid} view={promptView} busy={busy} known={known} />
      ) : (
        <div className="cv-native">
          에이전트가 터미널에서 답을 기다립니다(허락·선택 창).
          <button onClick={() => { ctx.viewer.setActive(sid, 'term'); requestAnimationFrame(() => getHost(sid)?.focusTerminal()); }}>터미널에서 답하기</button>
        </div>
      )}
    </div>
  );
  if (collapsed) {
    const first = lastReply?.text.split('\n').find((l) => l.trim())?.replace(/[#*`>_]/g, '').trim() ?? '';
    return (
      <div className="cv-chat cv-chat-folded" ref={stage}>
        <div className="rd-col cv-col">
          <div className="cv-last">{working ? <><span className="rd-pulse" /> 작업 중…</> : first || '아직 답이 없습니다'}</div>
          {input}
        </div>
      </div>
    );
  }
  return (
    <div className="cv-chat" ref={stage}>
      <div className="rd-scroll" ref={scroller} onScroll={onScroll} {...refLinkHandlers}>
        <div className="rd-col rd-flow cv-col" ref={col}>
          <Body state={state} error={transcript.error} />
          {live ? <LiveMessage text={live.text} done={live.done} /> : null}
          {queued.map((text, i) => <div key={`q${i}`} className="rd-user rd-queued"><div className="rd-bubble">{text}</div></div>)}
          {working && !live ? <Working since={turnStartedAt(state)} /> : null}
          {input}
        </div>
      </div>
    </div>
  );
}

/** A card: the file in a frame under a bar that names it, folds it (▾), shows it big (⤢) or in a browser tab (↗). */
function makeCard(item: ViewItem, rel: string, bustSeq: number | undefined): HTMLElement {
  const key = `${item.id}:${rel}`;
  const card = document.createElement('div');
  card.className = 'cv-card' + (foldedCards.has(key) ? ' cv-folded' : '');
  card.dataset.cvCard = rel;
  const bar = document.createElement('div');
  bar.className = 'cv-card-bar';
  const name = document.createElement('span');
  name.textContent = rel;
  const acts = document.createElement('span');
  acts.className = 'cv-card-acts';
  const fold = document.createElement('button');
  const setFold = () => { const f = card.classList.contains('cv-folded'); fold.textContent = f ? '▸' : '▾'; fold.title = f ? '펴기' : '접기'; };
  fold.addEventListener('click', () => {
    card.classList.toggle('cv-folded');
    if (card.classList.contains('cv-folded')) foldedCards.add(key); else foldedCards.delete(key);
    setFold();
  });
  setFold();
  const grow = document.createElement('button');
  grow.textContent = '⤢';
  grow.title = '크게 보기 (Esc로 닫기)';
  grow.addEventListener('click', () => card.dispatchEvent(new CustomEvent('cv-enlarge', { detail: rel, bubbles: true })));
  const open = document.createElement('a');
  open.textContent = '↗';
  open.title = '브라우저 탭으로';
  open.href = canvasFileUrl(item, rel);
  open.target = '_blank';
  open.rel = 'noreferrer';
  acts.append(fold, grow, open);
  bar.append(name, acts);
  const frame = document.createElement('iframe');
  frame.dataset.canvasFile = rel;
  frame.setAttribute('sandbox', FRAME_SANDBOX);
  frame.referrerPolicy = 'no-referrer';
  frame.title = rel;
  frame.src = canvasFileUrl(item, rel, bustSeq);
  card.append(bar, frame);
  return card;
}

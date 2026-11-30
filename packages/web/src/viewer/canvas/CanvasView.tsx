import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewItem } from '@ttym/api';
import { getHost } from '@ttym/ui';
import { WorkspaceSessionsContext } from '../../workspace/session-context.js';
import { useReader } from '../../reader/useReader.js';
import { Body, LiveMessage, Working } from '../../reader/ReaderView.js';
import { WebComposer } from '../../reader/WebComposer.js';
import { pendingMessages, turnStartedAt } from '../../reader/model.js';
import { refLinkHandlers } from '../../reader/ref-links.js';
import { bridgeFrames, canvasFileFor, canvasFileUrl, FRAME_SANDBOX } from './bridge.js';
import '../../reader/reader.css';
import './canvas.css';

type Slot = { x: number; y: number; w: number; h: number };

/** The field with nothing read from the screen: empty, ours from the first key. */
const EMPTY_PROMPT: Extract<NonNullable<ReturnType<typeof useReader>['dock']>['view'], { kind: 'prompt' }> = { kind: 'prompt', lines: [], caret: null, status: [] };

/** Files whose change means the whole page must load again (anything that is not one card's own .html). */
function pageReloadNeeded(files: string[], cardFiles: Set<string>): boolean {
  return files.some((f) => f === 'index.html' || !/\.html?$/i.test(f) || !cardFiles.has(f));
}

/**
 * A canvas tab: `index.html` of the canvas directory as the page, and the conversation drawn where the page put
 * its <ttym-chat> (laid over the frame at the box the page reports, following its scroll). A page without one gets
 * the conversation in a column on the right.
 *
 * The page stays a sandboxed frame; the conversation is this app's own reader and input, so nothing of ttym is
 * handed to the page. Changed files reload alone: the page when index.html (or an asset) changed, a card when its file did.
 */
export function CanvasView({ sid, item }: { sid: number; item: ViewItem }) {
  const ctx = useContext(WorkspaceSessionsContext);
  const box = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLIFrameElement>(null);
  const [slot, setSlot] = useState<Slot | null | undefined>(undefined);
  const [pageBust, setPageBust] = useState(0);
  const seen = useRef(item.changed?.seq ?? 0);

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
      onSlots: (frame, slots) => { if (frame === page.current) setSlot(slots[0] ? { x: slots[0].x, y: slots[0].y, w: slots[0].w, h: slots[0].h } : null); },
      onSize: (frame, h) => { if (frame !== page.current) frame.style.height = `${Math.max(80, Math.min(h, 720))}px`; },
    });
  }, [sid, item.id, item.canvas]);

  // Changed files: cards reload in CanvasChat; the page reloads here when its own file or a shared asset changed.
  const cards = useRef(new Set<string>());
  useEffect(() => {
    const ch = item.changed;
    if (!ch || ch.seq === seen.current) return;
    seen.current = ch.seq;
    if (pageReloadNeeded(ch.files, cards.current)) setPageBust(ch.seq);
  }, [item.changed?.seq]);

  const chat = ctx ? <CanvasChat sid={sid} item={item} cards={cards.current} /> : null;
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
        style={slot === null && chat ? { right: 'var(--cv-side-w)' } : undefined}
      />
      {chat && slot ? (
        <div className="cv-slot" style={{ left: slot.x, top: slot.y, width: slot.w, height: slot.h }}>{chat}</div>
      ) : chat && slot === null ? (
        <div className="cv-side">{chat}</div>
      ) : null}
    </div>
  );
}

/**
 * The conversation inside a canvas: the reader's blocks, the web input at the end, and any canvas file the agent
 * names in a reply drawn as a card right after the paragraph that names it.
 */
function CanvasChat({ sid, item, cards }: { sid: number; item: ViewItem; cards: Set<string> }) {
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

  // Stay at the bottom while the reader is there.
  const scroller = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const toLatest = useCallback(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; stuck.current = true; }, []);
  useLayoutEffect(() => { if (stuck.current) toLatest(); }, [state.blocks, working, live?.text.length, promptView !== null]);
  useEffect(() => {
    const el = col.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (stuck.current) toLatest(); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [toLatest]);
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
    const scan = () => {
      for (const md of Array.from(el.querySelectorAll<HTMLElement>('.rd-md:not(.rd-live)'))) {
        const named = Array.from(md.querySelectorAll<HTMLElement>('a[href]:not([data-cv]), :not(pre) > code:not([data-cv])'));
        for (const node of named) {
          node.dataset.cv = '1';
          const raw = node.tagName === 'A' ? node.getAttribute('href') ?? '' : node.textContent ?? '';
          const rel = canvasFileFor(item, raw);
          if (!rel) continue;
          // index.html is the page itself, already on screen; its name in a reply stays a link.
          if (rel === 'index.html') { if (node.tagName === 'A') { (node as HTMLAnchorElement).href = canvasFileUrl(item, rel); (node as HTMLAnchorElement).target = '_blank'; } continue; }
          if (node.tagName === 'A') { (node as HTMLAnchorElement).href = canvasFileUrl(item, rel); (node as HTMLAnchorElement).target = '_blank'; }
          if (md.querySelector(`[data-cv-card="${CSS.escape(rel)}"]`)) continue;
          const block = (node.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td') as HTMLElement | null) ?? node;
          const anchorBlock = block.closest('ul, ol, table') as HTMLElement | null ?? block;
          void check(rel).then((ok) => {
            if (!ok || md.querySelector(`[data-cv-card="${CSS.escape(rel)}"]`) || !anchorBlock.isConnected) return;
            cards.add(rel);
            const card = document.createElement('div');
            card.className = 'cv-card';
            card.dataset.cvCard = rel;
            const bar = document.createElement('div');
            bar.className = 'cv-card-bar';
            const name = document.createElement('span');
            name.textContent = rel;
            const open = document.createElement('a');
            open.textContent = '↗';
            open.title = 'open in a browser tab';
            open.href = canvasFileUrl(item, rel);
            open.target = '_blank';
            open.rel = 'noreferrer';
            bar.append(name, open);
            const frame = document.createElement('iframe');
            frame.dataset.canvasFile = rel;
            frame.setAttribute('sandbox', FRAME_SANDBOX);
            frame.referrerPolicy = 'no-referrer';
            frame.title = rel;
            frame.src = canvasFileUrl(item, rel, bust.current.get(rel));
            card.append(bar, frame);
            anchorBlock.after(card);
          });
        }
      }
    };
    scan();
    const mo = new MutationObserver(scan);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [item.id, item.target]);

  // A card's file changed: just that frame loads again.
  const seenSeq = useRef(item.changed?.seq ?? 0);
  useEffect(() => {
    const ch = item.changed;
    if (!ch || ch.seq === seenSeq.current) return;
    seenSeq.current = ch.seq;
    for (const rel of ch.files) {
      bust.current.set(rel, ch.seq);
      for (const f of Array.from(col.current?.querySelectorAll<HTMLIFrameElement>('.cv-card iframe') ?? [])) {
        if (f.dataset.canvasFile === rel) f.src = canvasFileUrl(item, rel, ch.seq);
      }
    }
  }, [item.changed?.seq]);

  const queued = pendingMessages(state);
  const busy = working || dock?.busy === true;
  return (
    <div className="cv-chat" ref={stage}>
      <div className="rd-scroll" ref={scroller} onScroll={onScroll} {...refLinkHandlers}>
        <div className="rd-col rd-flow cv-col" ref={col}>
          <Body state={state} error={transcript.error} />
          {live ? <LiveMessage text={live.text} done={live.done} /> : null}
          {queued.map((text, i) => <div key={`q${i}`} className="rd-user rd-queued"><div className="rd-bubble">{text}</div></div>)}
          {working && !live ? <Working since={turnStartedAt(state)} /> : null}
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
        </div>
      </div>
    </div>
  );
}

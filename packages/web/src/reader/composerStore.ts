import { useSyncExternalStore } from 'react';

/**
 * What the web composer holds for a pane, kept outside the component.
 *
 * The field is unmounted and mounted again more often than it looks: the agent repaints its prompt (a turn
 * starting or ending), a dialog takes the prompt's place, a long draft moves the field into the page. State
 * inside the component went with it — a draft written during a turn was gone when the turn ended (dev,
 * 2026-11-08). Kept here per session id, and the draft also in sessionStorage so a reload keeps it.
 */
export interface ComposerState {
  /** Our text, or null while the field mirrors the agent's prompt. */
  draft: string | null;
  /** Messages on their way (the server types, presses Enter and checks). */
  pending: number;
  /** Text handed in from outside the field (a canvas page, a review page), for the field to add to its draft. */
  insert?: { seq: number; text: string } | null;
}

interface Extra {
  /** Sends go one after another. */
  chain: Promise<void>;
  /** Texts we sent or handed over, newest last: known word for word when the agent shows one back wrapped. */
  sent: string[];
  /** What we emptied from the agent's prompt when taking it over; the screen can still show it for a moment. */
  takenOver: string;
  /** Where the caret was and whether the field had the keyboard when it went away. */
  caret: number | null;
  focused: boolean;
  /** How many fields for this session are on screen; with none, handed-in text is typed into the agent's own prompt. */
  mounted: number;
}

const KEY = (sid: number) => `ttym-composer-draft-${sid}`;
const states = new Map<number, ComposerState>();
const extras = new Map<number, Extra>();
const listeners = new Map<number, Set<() => void>>();

export function composerState(sid: number): ComposerState {
  let s = states.get(sid);
  if (!s) {
    let draft: string | null = null;
    try { draft = sessionStorage.getItem(KEY(sid)) || null; } catch {}
    s = { draft, pending: 0 };
    states.set(sid, s);
  }
  return s;
}

export function updateComposer(sid: number, patch: (s: ComposerState) => Partial<ComposerState>): void {
  const cur = composerState(sid);
  const p = patch(cur);
  const next = { ...cur, ...p };
  if (next.draft === cur.draft && next.pending === cur.pending && next.insert === cur.insert) return;
  states.set(sid, next);
  if ('draft' in p) {
    try {
      if (next.draft) sessionStorage.setItem(KEY(sid), next.draft);
      else sessionStorage.removeItem(KEY(sid));
    } catch {}
  }
  for (const l of listeners.get(sid) ?? []) l();
}

export function composerExtra(sid: number): Extra {
  let e = extras.get(sid);
  if (!e) { e = { chain: Promise.resolve(), sent: [], takenOver: '', caret: null, focused: false, mounted: 0 }; extras.set(sid, e); }
  return e;
}

export function useComposerState(sid: number): ComposerState {
  return useSyncExternalStore(
    (l) => {
      let set = listeners.get(sid);
      if (!set) { set = new Set(); listeners.set(sid, set); }
      set.add(l);
      return () => { set!.delete(l); };
    },
    () => composerState(sid),
  );
}

let insertSeq = 0;

/**
 * Put text into the session's input, not sent: the person reads it and sends it. With the web field on screen it is
 * added to the field's draft (the field takes over what the agent's prompt held, as typing would); without one it is
 * typed into the agent's own prompt.
 */
export function handToComposer(sid: number, text: string, typeIntoAgent: (text: string) => Promise<unknown>): void {
  if (!text) return;
  if (composerExtra(sid).mounted > 0) { updateComposer(sid, () => ({ insert: { seq: ++insertSeq, text } })); return; }
  void typeIntoAgent(text).catch(() => {});
}

/** Take a text handed in earlier back out of the draft (a pick undone or swapped). Only a draft the field owns; else nothing. */
export function takeFromComposer(sid: number, text: string): void {
  const s = composerState(sid);
  if (!text || !s.draft) return;
  const at = s.draft.lastIndexOf(text);
  if (at < 0) return;
  const next = (s.draft.slice(0, at) + s.draft.slice(at + text.length)).replace(/\n{2,}/g, '\n').replace(/^\s*\n|\n\s*$/g, '');
  updateComposer(sid, () => ({ draft: next.trim() ? next : null }));
}

import { useEffect, useRef } from 'react';
import type { ViewItem } from '@ttym/api';
import { viewSrc } from '../content.js';
import { bridgeFrames } from '../canvas/bridge.js';

/**
 * The browser renders it: HTML, PDF, a site directory, a URL.
 *
 * A local file runs sandboxed *without* allow-same-origin. Same origin
 * would hand the page our DOM, localStorage, /api and /ws — and a report an
 * agent just generated is not trusted code. A URL is somebody else's
 * origin already; there the sandbox keeps its own cookies and scripts so
 * the site actually works.
 *
 * A local page may still hand text to this session's input by postMessage: a review-html page's
 * 'bp 입력창에 넣기' (bp:compose) lands there as a draft (canvas/bridge.ts). A URL tab gets no such bridge.
 */
export function FrameView({ sid, item }: { sid?: number; item: ViewItem }) {
  const local = item.kind !== 'url';
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!local || sid === undefined || !box.current) return;
    return bridgeFrames(box.current, sid, item);
  }, [local, sid, item.id]);
  return (
    <div ref={box} style={{ display: 'contents' }}>
      <iframe
        className="viewer-frame"
        src={viewSrc(item)}
        title={item.name}
        sandbox={local ? 'allow-scripts allow-forms allow-popups allow-downloads allow-modals' : 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals'}
        referrerPolicy="no-referrer"
      />
    </div>
  );
}

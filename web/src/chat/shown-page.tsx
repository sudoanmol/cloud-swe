import type { PageMessage } from '@cloud-swe/protocol/pages';
import * as stylex from '@stylexjs/stylex';
import { Maximize2 } from 'lucide-react';
import { Suspense, useEffect, useRef, useState } from 'react';

import { color, radius } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { part } from '../ui/part.ts';

const styles = stylex.create({
  box: {
    overflow: 'hidden',
    backgroundColor: color.raised,
    borderColor: color.line,
    borderRadius: radius.huge,
    borderStyle: 'solid',
    borderWidth: 1,
  },
  head: { display: 'flex', alignItems: 'center', gap: 8, paddingBlock: 5, paddingInline: '16px 6px' },
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: 13,
    fontWeight: 550,
    lineHeight: '20px',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  frame: { display: 'block', width: '100%', borderStyle: 'none' },
  height: (pixels: number) => ({ height: pixels }),
});

const FIRST_HEIGHT = 220;
const MOST_HEIGHT = 560;
/** Its own policy locks it up the same way: it can't reach the app (server/src/tools/show-html.ts). */
const LOCKS = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

const PageDialog = part(() => import('./page-dialog.tsx'));

const isMessage = (data: unknown): data is PageMessage =>
  typeof data === 'object' && data !== null && 'height' in data && typeof data.height === 'number';

const placeOf = (id: string) => `page-height:${id}`;

/**
 * As high as the page in it, up to a limit past which it scrolls. The tab remembers it, so that a chat that is opened
 * again stands still at its end while its pages load.
 */
function useHeight(id: string) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(() => Number(sessionStorage.getItem(placeOf(id))) || FIRST_HEIGHT);

  useEffect(() => {
    const onMessage = ({ source, data }: MessageEvent) => {
      if (source === null || source !== frame.current?.contentWindow || !isMessage(data)) return;
      const next = Math.min(MOST_HEIGHT, Math.max(1, Math.ceil(data.height)));
      sessionStorage.setItem(placeOf(id), String(next));
      setHeight(next);
    };

    window.addEventListener('message', onMessage);

    return () => window.removeEventListener('message', onMessage);
  }, [id]);

  return { frame, height };
}

/** A page that the agent made, in the chat. */
export function ShownPage({ chat, id, title }: { chat: string; id: string; title: string }) {
  const { frame, height } = useHeight(id);
  const [dialog, setDialog] = useState<'never' | 'open' | 'closed'>('never');
  const address = `/v1/sessions/${chat}/pages/${id}`;

  return (
    <section aria-label={title} {...stylex.props(styles.box)}>
      <div {...stylex.props(styles.head)}>
        <h3 {...stylex.props(styles.title)}>{title}</h3>
        <IconButton label="Full screen" onClick={() => setDialog('open')}>
          <Maximize2 size={15} aria-hidden />
        </IconButton>
      </div>
      <iframe
        ref={frame}
        src={address}
        title={title}
        sandbox={LOCKS}
        {...stylex.props(styles.frame, styles.height(height))}
      />
      {dialog !== 'never' && (
        <Suspense>
          <PageDialog
            address={address}
            title={title}
            locks={LOCKS}
            isOpen={dialog === 'open'}
            onClose={() => setDialog('closed')}
          />
        </Suspense>
      )}
    </section>
  );
}

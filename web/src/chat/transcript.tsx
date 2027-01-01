import type { Snapshot } from '@cloud-swe/protocol';
import { MessageScroller, useMessageScroller } from '@shadcn/react/message-scroller';
import * as stylex from '@stylexjs/stylex';
import { ArrowDown } from 'lucide-react';
import { type PointerEvent, useEffect, useRef, useState } from 'react';

import type { Outgoing } from '../composer/send.ts';
import { color, screen } from '../tokens.stylex.ts';
import { Button } from '../ui/button.tsx';
import { hasProblem, isAtSomething } from './doing.ts';
import { ItemView } from './items.tsx';
import { Now } from './now.tsx';
import { isBusy } from './pending.ts';
import { Problem } from './problem.tsx';
import { spaceOver } from './space.ts';
import { type Item, itemsIn } from './turns.ts';

const styles = stylex.create({
  root: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    // Until it stands where it should.
    visibility: { default: 'visible', ':is([data-pending-scroll])': 'hidden' },
  },
  scroll: {
    flexGrow: 1,
    minHeight: 0,
    overflowX: 'hidden',
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    outline: 'none',
    scrollbarGutter: { default: 'stable both-edges', [screen.phone]: 'auto' },
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    maxWidth: 768,
    marginInline: 'auto',
    paddingBlock: '20px 28px',
    paddingInline: { default: 24, [screen.phone]: 16 },
  },
  item: { minWidth: 0 },
  below: { marginTop: 8 },
  problem: { marginTop: 18 },
  older: { display: 'flex', justifyContent: 'center', paddingTop: 12 },
  newest: {
    position: 'absolute',
    bottom: 10,
    left: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    height: 34,
    paddingInline: '12px 14px',
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: 17,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 4px 14px -4px ${color.shadow}`,
    cursor: 'default',
    fontSize: 13,
    fontWeight: 500,
    opacity: { default: 1, ':is([data-active=false])': 0 },
    outlineColor: color.sky,
    outlineOffset: 2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    transform: { default: 'translateX(-50%)', ':is([data-active=false])': 'translate(-50%, 6px)' },
    transitionDuration: '140ms',
    transitionProperty: 'opacity, transform',
  },
});

/** From how far away what is older is asked for. */
const AHEAD = '800px 0px 0px';

type Older = { load: () => void; isPending: boolean };

/** What is older comes as soon as somebody scrolls near it. */
function OlderButton({ older: { load, isPending } }: { older: Older }) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = box.current;
    if (!element || isPending) return undefined;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) load();
      },
      { root: element.parentElement, rootMargin: AHEAD },
    );

    observer.observe(element);

    return () => observer.disconnect();
  }, [load, isPending]);

  return (
    <div ref={box} {...stylex.props(styles.older)}>
      <Button tone="ghost" disabled={isPending} onClick={load}>
        Show earlier messages
      </Button>
    </div>
  );
}

/** Whether these are the last words of a turn that is over. */
function endsTurn(items: readonly Item[], index: number, isOver: boolean) {
  const next = items[index + 1];
  if (items[index]?.kind !== 'text') return false;
  // What waits to be read stands below words that still come in.
  if (next?.kind === 'said' && next.steer === 'unread') return isOver;

  return next ? ['said', 'news', 'compaction'].includes(next.kind) : isOver;
}

/**
 * The scroller lets go of where it stands when somebody turns a wheel, swipes or presses a key, but not when they drag
 * the scroll bar, which is a press on the box itself. So that passes for a wheel.
 */
function letGo({ target, currentTarget }: PointerEvent) {
  if (target === currentTarget) currentTarget.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
}

/** Goes to a message that was just sent into the work, when it landed out of sight. */
function Follow({ id }: { id: string | undefined }) {
  const { scrollToEnd } = useMessageScroller();

  useEffect(() => {
    const item = id === undefined ? null : document.querySelector(`[data-message-id="${id}"]`);
    const view = item?.closest('[role=region]');
    if (!item || !view) return;
    if (item.getBoundingClientRect().bottom > view.getBoundingClientRect().bottom) scrollToEnd({ behavior: 'auto' });
  }, [id, scrollToEnd]);

  return null;
}

/**
 * The message that the scroller brings to the top: the newest. One sent into the work isn't, or what goes on above it
 * would leave the page. Nor is the one that the chat opened with, once it stands: the scroller would go to it again
 * whenever one row takes the place of another.
 */
function useAnchor(snapshot: Snapshot, items: readonly Item[]) {
  const newest = items.findLast((item) => item.kind === 'said' && item.steer === undefined)?.key;
  const [first] = useState({ snapshot, newest });

  return snapshot !== first.snapshot && newest === first.newest ? undefined : newest;
}

type Props = { snapshot: Snapshot; outgoing: readonly Outgoing[]; older: Older | undefined };

/** All that was said and done in a chat, and what goes on right now. */
export default function Transcript({ snapshot, outgoing, older }: Props) {
  const { session } = snapshot;
  const items = itemsIn(snapshot, outgoing);
  const anchor = useAnchor(snapshot, items);
  const isOver = !isBusy(session);
  const isAsking = [...session.questions, ...session.secretRequests].some(({ state }) => state === 'pending');
  // Work that goes on shows where it is, a question what led to it, and an answer from the message on that it is to.
  const [position] = useState<'last-anchor' | 'end'>(isOver && !isAsking ? 'last-anchor' : 'end');

  return (
    <MessageScroller.Provider autoScroll defaultScrollPosition={position} scrollPreviousItemPeek={20}>
      <Follow id={outgoing.findLast(({ mode }) => mode === 'steer')?.operationId} />
      <MessageScroller.Root {...stylex.props(styles.root)}>
        <MessageScroller.Viewport aria-label="Transcript" onPointerDown={letGo} {...stylex.props(styles.scroll)}>
          {older && <OlderButton older={older} />}
          <MessageScroller.Content {...stylex.props(styles.column)}>
            {items.map((item, index) => (
              <MessageScroller.Item
                key={item.key}
                messageId={item.key}
                scrollAnchor={item.key === anchor}
                {...stylex.props(styles.item, spaceOver(item, items[index - 1]))}
              >
                <ItemView
                  chat={session.id}
                  item={item}
                  isLast={index === items.length - 1}
                  isAnswer={endsTurn(items, index, isOver)}
                />
              </MessageScroller.Item>
            ))}
            {isAtSomething(session) && (
              <MessageScroller.Item key="now" messageId="now" {...stylex.props(styles.item, styles.below)}>
                <Now snapshot={snapshot} />
              </MessageScroller.Item>
            )}
            {hasProblem(session) && (
              <MessageScroller.Item key="problem" messageId="problem" {...stylex.props(styles.item, styles.problem)}>
                <Problem session={session} />
              </MessageScroller.Item>
            )}
          </MessageScroller.Content>
        </MessageScroller.Viewport>
        <MessageScroller.Button behavior="smooth" {...stylex.props(styles.newest)}>
          <ArrowDown size={14} aria-hidden />
          Newest
        </MessageScroller.Button>
      </MessageScroller.Root>
    </MessageScroller.Provider>
  );
}

import type { Snapshot } from '@cloud-swe/protocol';
import { MessageScroller, useMessageScroller } from '@shadcn/react/message-scroller';
import * as stylex from '@stylexjs/stylex';
import { ArrowDown } from 'lucide-react';
import { memo, type PointerEvent, useEffect, useRef, useState } from 'react';

import type { Outgoing } from '../composer/send.ts';
import { color, screen } from '../tokens.stylex.ts';
import { Button } from '../ui/button.tsx';
import { hasProblem, isAtSomething } from './doing.ts';
import { type ItemProps, ItemView } from './items.tsx';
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
    justifyContent: 'center',
    width: 34,
    height: 34,
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: 17,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 4px 14px -4px ${color.shadow}`,
    cursor: 'default',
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

type Older = { load: () => void; isPending: boolean; isError: boolean };

/** What is older comes as soon as somebody scrolls near it. After an error it waits for a press, or it would ask without end. */
function OlderButton({ older: { load, isPending, isError } }: { older: Older }) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = box.current;
    if (!element || isPending || isError) return undefined;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) load();
      },
      { root: element.parentElement, rootMargin: AHEAD },
    );

    observer.observe(element);

    return () => observer.disconnect();
  }, [load, isPending, isError]);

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
 * would leave the page. Nor is the one that the chat opened with, because a chat opens at its end.
 */
function useAnchor(items: readonly Item[]) {
  const newest = items.findLast((item) => item.kind === 'said' && item.steer === undefined)?.key;
  const [first] = useState(newest);

  return newest === first ? undefined : newest;
}

type LineProps = ItemProps & { space: ReturnType<typeof spaceOver>; isAnchor: boolean };

/** One item in its place. `memo`: React Compiler keeps what is in a row, but would still call the row of every item. */
const Line = memo(function Line({ space, isAnchor, ...shown }: LineProps) {
  return (
    <MessageScroller.Item messageId={shown.item.key} scrollAnchor={isAnchor} {...stylex.props(styles.item, space)}>
      <ItemView {...shown} />
    </MessageScroller.Item>
  );
});

type Props = { snapshot: Snapshot; outgoing: readonly Outgoing[]; older: Older | undefined };

/** All that was said and done in a chat, and what goes on right now. */
export default function Transcript({ snapshot, outgoing, older }: Props) {
  const { session } = snapshot;
  const items = itemsIn(snapshot, outgoing);
  const anchor = useAnchor(items);
  const isOver = !isBusy(session);

  return (
    <MessageScroller.Provider autoScroll defaultScrollPosition="end" scrollPreviousItemPeek={20}>
      <Follow id={outgoing.findLast(({ mode }) => mode === 'steer')?.operationId} />
      <MessageScroller.Root {...stylex.props(styles.root)}>
        <MessageScroller.Viewport aria-label="Transcript" onPointerDown={letGo} {...stylex.props(styles.scroll)}>
          {older && <OlderButton older={older} />}
          <MessageScroller.Content {...stylex.props(styles.column)}>
            {items.map((item, index) => (
              <Line
                key={item.key}
                chat={session.id}
                item={item}
                space={spaceOver(item, items[index - 1])}
                isAnchor={item.key === anchor}
                isLast={index === items.length - 1}
                isAnswer={endsTurn(items, index, isOver)}
              />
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
        <MessageScroller.Button behavior="smooth" aria-label="Newest" title="Newest" {...stylex.props(styles.newest)}>
          <ArrowDown size={16} aria-hidden />
        </MessageScroller.Button>
      </MessageScroller.Root>
    </MessageScroller.Provider>
  );
}

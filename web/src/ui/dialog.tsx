import { Dialog as Base } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import { X } from 'lucide-react';
import { useRef, type ReactNode } from 'react';

import { color, ease, radius, screen } from '../tokens.stylex.ts';
import { IconButton } from './button.tsx';
import { UpperEdge } from './upper-edge.tsx';

const COMING = ':is([data-starting-style])';
const GOING = ':is([data-ending-style])';
const STILL = '@media (prefers-reduced-motion: reduce)';

const styles = stylex.create({
  shade: {
    position: 'fixed',
    zIndex: 2,
    inset: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.32)',
    opacity: { default: 1, [COMING]: 0, [GOING]: 0 },
    transitionDuration: '180ms',
    transitionProperty: 'opacity',
  },
  // A sheet at a phone's lower edge, and a box in the middle elsewhere.
  box: {
    position: 'fixed',
    zIndex: 2,
    top: { default: '50%', [screen.phone]: 'auto' },
    bottom: { default: 'auto', [screen.phone]: 'var(--keyboard)' },
    left: '50%',
    display: 'flex',
    flexDirection: 'column',
    width: { default: 'calc(100vw - 48px)', [screen.phone]: '100vw' },
    maxHeight: 'calc(var(--screen) - 48px - env(safe-area-inset-top))',
    overflow: 'hidden',
    backgroundColor: color.raised,
    borderColor: color.lineStrong,
    borderRadius: { default: radius.huge, [screen.phone]: `${radius.huge} ${radius.huge} 0 0` },
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 24px 64px -16px ${color.shadow}, 0 2px 6px ${color.shadow}`,
    color: color.ink,
    opacity: { default: 1, [COMING]: 0, [GOING]: 0 },
    outline: 'none',
    transform: {
      default: 'translate(-50%, -50%)',
      [COMING]: { default: 'translate(-50%, -50%) scale(0.97)', [STILL]: 'translate(-50%, -50%)' },
      [screen.phone]: {
        default: 'translate(-50%, 0)',
        [COMING]: 'translate(-50%, 24px)',
        [GOING]: 'translate(-50%, 24px)',
      },
    },
    transitionDuration: { default: '200ms', [GOING]: '130ms' },
    transitionProperty: 'opacity, transform',
    transitionTimingFunction: ease.out,
  },
  narrow: { maxWidth: { default: 420, [screen.phone]: 'none' } },
  wide: { maxWidth: { default: 720, [screen.phone]: 'none' } },
  // As high whatever is in it, which lays itself out and scrolls.
  tall: { maxWidth: { default: 760, [screen.phone]: 'none' }, height: { default: 560, [screen.phone]: '100%' } },
  filled: { display: 'flex', flexGrow: 1, minHeight: 0 },
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 12,
    paddingBlock: '14px 10px',
    paddingInline: '20px 12px',
  },
  title: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere', fontSize: 16, fontWeight: 600, lineHeight: '24px' },
  body: {
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    paddingBottom: { default: 20, [screen.phone]: 'calc(20px + var(--below))' },
    paddingInline: 20,
  },
  // Always in sight, below what scrolls.
  foot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexShrink: 0,
    gap: 8,
    paddingBlock: { default: 12, [screen.phone]: '12px calc(12px + var(--below))' },
    paddingInline: 20,
    borderTopColor: color.line,
    borderTopStyle: 'solid',
    borderTopWidth: 1,
  },
});

type Props = {
  title: string;
  isOpen: boolean;
  onClose: () => void;
  size?: 'narrow' | 'wide' | 'tall';
  foot?: ReactNode;
  children: ReactNode;
};

/** Something to finish or put away before going on. */
export function Dialog({ title, isOpen, onClose, size, foot, children }: Props) {
  const box = useRef<HTMLDivElement>(null);

  return (
    <Base.Root open={isOpen} onOpenChange={(isNowOpen) => !isNowOpen && onClose()}>
      <Base.Portal>
        <Base.Backdrop {...stylex.props(styles.shade)} />
        <UpperEdge of="shaded" />
        {/* Otherwise the first button has the focus, with a ring around it on a phone. */}
        <Base.Popup ref={box} initialFocus={box} {...stylex.props(styles.box, styles[size ?? 'narrow'])}>
          <div {...stylex.props(styles.head)}>
            <Base.Title {...stylex.props(styles.title)}>{title}</Base.Title>
            <Base.Close render={<IconButton label="Close" />}>
              <X size={17} aria-hidden />
            </Base.Close>
          </div>
          <div {...stylex.props(size === 'tall' ? styles.filled : styles.body)}>{children}</div>
          {foot && <div {...stylex.props(styles.foot)}>{foot}</div>}
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}

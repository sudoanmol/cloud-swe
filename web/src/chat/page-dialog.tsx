import { Dialog } from '@base-ui/react/dialog';
import * as stylex from '@stylexjs/stylex';
import { X } from 'lucide-react';

import { color, ease } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';

const COMING = ':is([data-starting-style])';
const GOING = ':is([data-ending-style])';

const styles = stylex.create({
  box: {
    position: 'fixed',
    zIndex: 2,
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    height: 'var(--screen)',
    paddingTop: 'env(safe-area-inset-top)',
    backgroundColor: color.raised,
    color: color.ink,
    opacity: { default: 1, [COMING]: 0, [GOING]: 0 },
    outline: 'none',
    transitionDuration: { default: '160ms', [GOING]: '100ms' },
    transitionProperty: 'opacity',
    transitionTimingFunction: ease.out,
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 8,
    minHeight: 48,
    paddingInline: '20px 8px',
    borderBottomColor: color.line,
    borderBottomStyle: 'solid',
    borderBottomWidth: 1,
  },
  title: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    fontSize: 14,
    fontWeight: 550,
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  frame: { flexGrow: 1, minHeight: 0, width: '100%', borderStyle: 'none' },
});

type Props = { address: string; title: string; locks: string; isOpen: boolean; onClose: () => void };

/** A page that the agent made, with the whole screen to itself. */
export default function PageDialog({ address, title, locks, isOpen, onClose }: Props) {
  return (
    <Dialog.Root open={isOpen} onOpenChange={(isNowOpen) => !isNowOpen && onClose()}>
      <Dialog.Portal>
        <Dialog.Popup {...stylex.props(styles.box)}>
          <div {...stylex.props(styles.head)}>
            <Dialog.Title {...stylex.props(styles.title)}>{title}</Dialog.Title>
            <Dialog.Close render={<IconButton label="Close" />}>
              <X size={17} aria-hidden />
            </Dialog.Close>
          </div>
          <iframe src={address} title={title} sandbox={locks} {...stylex.props(styles.frame)} />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

import { Toast } from '@base-ui/react/toast';
import * as stylex from '@stylexjs/stylex';
import { useEffect } from 'react';

import { color, ease, font, shape } from '../tokens.stylex.ts';
import { showToasts } from './toast.ts';

const toasts = Toast.createToastManager();

const WIDE = '@media (min-width: 700px)';
const STILL = '@media (prefers-reduced-motion: reduce)';
const COMING = ':is([data-starting-style])';
const GOING = ':is([data-ending-style])';
const AWAY = 'translateY(calc(100% + 1rem))';

const styles = stylex.create({
  viewport: {
    position: 'fixed',
    zIndex: 1,
    right: { default: '1rem', [WIDE]: '1.5rem' },
    bottom: { default: 'calc(1rem + var(--below) + var(--keyboard))', [WIDE]: '1.5rem' },
    left: { default: '1rem', [WIDE]: 'auto' },
    display: 'flex',
    flexDirection: 'column',
    gap: '0.5rem',
    width: { default: 'auto', [WIDE]: '22rem' },
    fontFamily: font.sans,
  },
  toast: {
    display: 'flex',
    alignItems: 'start',
    gap: '0.75rem',
    paddingBlock: '0.875rem',
    paddingInline: '1.125rem 0.625rem',
    backgroundColor: color.solid,
    clipPath: shape.stepped,
    color: color.onSolid,
    opacity: { default: 1, [COMING]: 0, [GOING]: 0 },
    outlineOffset: -6,
    transform: {
      default: 'translate(var(--toast-swipe-movement-x, 0), var(--toast-swipe-movement-y, 0))',
      [COMING]: { default: AWAY, [STILL]: 'none' },
      [GOING]: { default: AWAY, [STILL]: 'none' },
    },
    transitionDuration: { default: '400ms', [GOING]: '200ms' },
    transitionProperty: 'opacity, transform',
    transitionTimingFunction: ease.out,
  },
  words: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  title: { margin: 0, fontSize: '0.9375rem', fontWeight: 600, lineHeight: 1.4 },
  description: { margin: 0, fontSize: '0.875rem', lineHeight: 1.4, opacity: 0.75 },
  close: {
    flexShrink: 0,
    width: '2rem',
    height: '2rem',
    margin: '-0.3125rem 0',
    padding: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    fontSize: '1.25rem',
    lineHeight: 1,
    transform: { default: 'none', ':active': 'scale(0.95)' },
    transitionDuration: '160ms',
    transitionProperty: 'transform',
    transitionTimingFunction: ease.out,
  },
});

function List() {
  return Toast.useToastManager().toasts.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      swipeDirection={['down', 'right']}
      data-toast=""
      {...stylex.props(styles.toast)}
    >
      <div {...stylex.props(styles.words)}>
        <Toast.Title {...stylex.props(styles.title)} />
        <Toast.Description {...stylex.props(styles.description)} />
      </div>
      <Toast.Close aria-label="Dismiss" {...stylex.props(styles.close)}>
        ×
      </Toast.Close>
    </Toast.Root>
  ));
}

/** Short messages over the page, in the corner or along a phone's lower edge. */
export default function Toasts() {
  // After the provider's own effect, which listens to them.
  useEffect(() => showToasts(toasts), []);

  return (
    <Toast.Provider toastManager={toasts}>
      <Toast.Portal>
        <Toast.Viewport {...stylex.props(styles.viewport)}>
          <List />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';

import { color, ease, shape } from '../tokens.stylex.ts';

const HOVER = '@media (hover: hover) and (pointer: fine)';

const styles = stylex.create({
  link: {
    display: 'block',
    borderRadius: 6,
    color: color.onText,
    textDecoration: 'none',
    outlineColor: color.text,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 3,
    touchAction: 'manipulation',
    transform: { default: 'none', ':active': 'scale(0.97)' },
    transitionDuration: '160ms',
    transitionProperty: 'transform',
    transitionTimingFunction: ease.out,
    userSelect: 'none',
    WebkitTouchCallout: 'none',
  },
  // Apart from the link, whose focus ring the cut would take away.
  face: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '0.625rem',
    minWidth: '15.5rem',
    height: '3.25rem',
    paddingInline: '1.375rem',
    backgroundColor: color.text,
    boxShadow: {
      default: 'inset 0 -3px 0 rgb(128 128 140 / 0.55)',
      ':active': 'inset 0 0 0 rgb(128 128 140 / 0.55)',
    },
    clipPath: shape.stepped,
    fontSize: '1rem',
    fontWeight: 600,
    letterSpacing: '-0.01em',
    opacity: { default: 1, [HOVER]: { default: 1, ':hover': 0.9 } },
    transitionDuration: '160ms',
    transitionProperty: 'opacity, box-shadow',
    transitionTimingFunction: 'ease',
  },
});

function GitHubMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

/**
 * Goes to GitHub and, by way of the server, back to this page. It is a plain link, so all of that is the browser's own.
 * While `isFinishing`, after the way back, there is nothing to press.
 */
export function SignInButton({
  isFinishing,
  onLeave,
}: {
  isFinishing: boolean;
  onLeave: (isLeaving: boolean) => void;
}) {
  const [isLeaving, setLeaving] = useState(false);

  useEffect(() => {
    // Back from GitHub with the browser's button, the page may be as it was left.
    const back = () => {
      setLeaving(false);
      onLeave(false);
    };

    window.addEventListener('pageshow', back);

    return () => window.removeEventListener('pageshow', back);
  }, [onLeave]);

  const leave = (event: React.MouseEvent) => {
    // In a new tab, this page stays as it is.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    setLeaving(true);
    onLeave(true);
  };

  const waiting = isFinishing ? 'Signing you in…' : 'Opening GitHub…';
  const isBusy = isFinishing || isLeaving;

  return (
    <a
      href={isFinishing ? undefined : '/v1/auth/login'}
      aria-busy={isBusy}
      onClick={leave}
      {...stylex.props(styles.link)}
    >
      <span {...stylex.props(styles.face)}>
        <GitHubMark />
        {isBusy ? waiting : 'Sign in with GitHub'}
      </span>
    </a>
  );
}

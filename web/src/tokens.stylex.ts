import * as stylex from '@stylexjs/stylex';

const DARK = '@media (prefers-color-scheme: dark)';

export const color = stylex.defineVars({
  // The page, and what lies beside, on and over it.
  ground: { default: '#ffffff', [DARK]: '#0e0e0f' },
  side: { default: '#f7f7f8', [DARK]: '#151517' },
  raised: { default: '#ffffff', [DARK]: '#1a1a1d' },
  // Over any of those: under the pointer, and picked or pressed.
  hover: { default: 'rgba(24, 24, 27, 0.045)', [DARK]: 'rgba(255, 255, 255, 0.055)' },
  active: { default: 'rgba(24, 24, 27, 0.075)', [DARK]: 'rgba(255, 255, 255, 0.09)' },
  line: { default: '#e7e7ea', [DARK]: '#27272b' },
  lineStrong: { default: '#d6d6db', [DARK]: '#38383e' },
  ink: { default: '#18181b', [DARK]: '#f4f4f5' },
  inkMuted: { default: '#5d5d66', [DARK]: '#a6a6af' },
  inkFaint: { default: '#74747e', [DARK]: '#83838d' },
  // The one main action of a page, and a toast.
  solid: { default: '#18181b', [DARK]: '#f4f4f5' },
  onSolid: { default: '#ffffff', [DARK]: '#18181b' },
  // Links, focus, and an agent at work.
  sky: { default: '#2b6cc4', [DARK]: '#9bb0e4' },
  // It waits for the person.
  attention: { default: '#a35200', [DARK]: '#f3b75c' },
  done: { default: '#1d7a46', [DARK]: '#6dcf97' },
  danger: { default: '#c0332e', [DARK]: '#f08a82' },
  // Behind a line that was added or removed, and behind what went wrong.
  added: { default: '#e5f5eb', [DARK]: '#13291c' },
  removed: { default: '#fcebea', [DARK]: '#331a19' },
  shadow: { default: 'rgba(24, 24, 27, 0.08)', [DARK]: 'rgba(0, 0, 0, 0.5)' },
});

export const ease = stylex.defineVars({
  // For what comes, goes or answers a press.
  out: 'cubic-bezier(0.23, 1, 0.32, 1)',
  // For what moves from one place to another.
  inOut: 'cubic-bezier(0.77, 0, 0.175, 1)',
});

export const font = stylex.defineVars({
  // For everything but the two below.
  sans: "'Geist Variable', system-ui, sans-serif",
  // For code, and what is like it: commands, paths, output.
  mono: "'Geist Mono Variable', ui-monospace, monospace",
  // For the name, the start page and a page's one heading.
  pixel: "'Geist Pixel', monospace",
});

/** For `font.pixel`, whose pixels are 38 thousandths of its size: sharp only where one is a whole number of the screen's. */
export const pixelSize = stylex.defineConsts({
  // Two thirds of a pixel each: two of a phone's.
  small: 'calc(2000px / 114)',
  // A pixel each.
  whole: 'calc(1000px / 38)',
  // Four thirds of a pixel each: four of a phone's.
  large: 'calc(4000px / 114)',
});

export const radius = stylex.defineConsts({ small: '6px', medium: '8px', large: '12px', huge: '16px' });

/** For `@media`: one column with a page at a time, or the sidebar beside the page. */
export const screen = stylex.defineConsts({
  phone: '@media (max-width: 799px)',
  // No room for the changes beside the chat.
  narrow: '@media (max-width: 1099px)',
  // Not for a finger, on which a hover stays behind after the tap.
  pointer: '@media (hover: hover) and (pointer: fine)',
});

export const shape = stylex.defineConsts({
  // For `clipPath`: a corner as pixel art has it, two steps of 3 px.
  stepped:
    'polygon(0 6px, 3px 6px, 3px 3px, 6px 3px, 6px 0, calc(100% - 6px) 0, calc(100% - 6px) 3px, calc(100% - 3px) 3px, calc(100% - 3px) 6px, 100% 6px, 100% calc(100% - 6px), calc(100% - 3px) calc(100% - 6px), calc(100% - 3px) calc(100% - 3px), calc(100% - 6px) calc(100% - 3px), calc(100% - 6px) 100%, 6px 100%, 6px calc(100% - 3px), 3px calc(100% - 3px), 3px calc(100% - 6px), 0 calc(100% - 6px))',
});

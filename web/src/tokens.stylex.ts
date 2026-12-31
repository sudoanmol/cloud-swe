import * as stylex from '@stylexjs/stylex';

const DARK = '@media (prefers-color-scheme: dark)';

export const color = stylex.defineVars({
  text: { default: '#18181b', [DARK]: '#f4f4f5' },
  // On a surface that has the text's colour.
  onText: { default: '#ffffff', [DARK]: '#0e0e0f' },
});

export const ease = stylex.defineVars({
  // For what comes, goes or answers a press.
  out: 'cubic-bezier(0.23, 1, 0.32, 1)',
  // For what moves from one place to another.
  inOut: 'cubic-bezier(0.77, 0, 0.175, 1)',
});

export const font = stylex.defineVars({
  sans: 'system-ui, sans-serif',
  // Drawn on a grid of 11 to the em, so it is sharp only at multiples of 11 px.
  pixel: "'Departure Mono', monospace",
});

export const shape = stylex.defineConsts({
  // For `clipPath`: a corner as pixel art has it, two steps of 3 px.
  stepped:
    'polygon(0 6px, 3px 6px, 3px 3px, 6px 3px, 6px 0, calc(100% - 6px) 0, calc(100% - 6px) 3px, calc(100% - 3px) 3px, calc(100% - 3px) 6px, 100% 6px, 100% calc(100% - 6px), calc(100% - 3px) calc(100% - 6px), calc(100% - 3px) calc(100% - 3px), calc(100% - 6px) calc(100% - 3px), calc(100% - 6px) 100%, 6px 100%, 6px calc(100% - 3px), 3px calc(100% - 3px), 3px calc(100% - 6px), 0 calc(100% - 6px))',
});

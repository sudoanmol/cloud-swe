import * as stylex from '@stylexjs/stylex';

const DARK = '@media (prefers-color-scheme: dark)';

export const color = stylex.defineVars({
  text: { default: '#18181b', [DARK]: '#f4f4f5' },
});

export const font = stylex.defineVars({
  sans: 'system-ui, sans-serif',
});

/**
 * Path: ios/web/src/shadow-css.ts
 * Used by: ios/web/src/main module
 * Purpose: CSS laid over the library's own inside each card's shadow root; its `--cv-*` colours come from style.css by inheritance.
 */

const changed = (type: string): string =>
  `:is([data-line], [data-column-number], [data-gutter-buffer], [data-no-newline])[data-line-type='${type}']`;

export const shadowCSS = `
:host {
  --diffs-light-bg: var(--cv-card);
  --diffs-dark-bg: var(--cv-card);
  --diffs-light: var(--cv-text);
  --diffs-dark: var(--cv-text);
  --diffs-font-family: var(--cv-mono);
  --diffs-header-font-family: var(--cv-mono);
  --diffs-font-size: calc(12px * var(--cv-scale));
  --diffs-line-height: calc(20px * var(--cv-scale));
  --diffs-fg-number-override: var(--cv-faint);
  --diffs-fg-number-addition-override: var(--cv-faint);
  --diffs-fg-number-deletion-override: var(--cv-faint);
  --diffs-bg-context-override: var(--cv-card);
  --diffs-bg-context-gutter-override: var(--cv-card);
  --diffs-bg-separator-override: var(--cv-hunk);
  --diffs-addition-color-override: var(--cv-added);
  --diffs-deletion-color-override: var(--cv-removed);
  --diffs-selection-number-fg: var(--cv-faint);
  background: var(--cv-card);
}

/* The theme sets its own background inline on the pre; the card colour wins over it. */
pre {
  --diffs-light-bg: var(--cv-card) !important;
  --diffs-dark-bg: var(--cv-card) !important;
}

/* Rows take the board's colours as they are; the library would mix them again. */
:is([data-line], [data-column-number], [data-gutter-buffer], [data-no-newline]) {
  --diffs-computed-diff-line-bg: var(--cv-card);
}
${changed('change-addition')} {
  --diffs-computed-diff-line-bg: var(--cv-added-bg);
}
${changed('change-deletion')} {
  --diffs-computed-diff-line-bg: var(--cv-removed-bg);
}
[data-selected-line] {
  --diffs-computed-selected-line-bg: var(--cv-accent-bg);
}
[data-column-number][data-selected-line] {
  box-shadow: inset 3px 0 var(--cv-accent);
}

[data-column-number] {
  font-size: calc(11px * var(--cv-scale));
}

/* The +/- marks are in the text colour, as on the board. */
[data-indicators='classic'] :is([data-line], [data-no-newline])::before {
  color: var(--cv-text);
}

/* The board's code is upright; the Catppuccin themes set some tokens in italics. */
[data-line] span {
  font-style: normal !important;
}

[data-separator='metadata'] {
  height: calc(24px * var(--cv-scale));
}
[data-separator='metadata'] [data-separator-wrapper] {
  inset-inline: 0 auto;
  padding-inline: 14px;
  color: var(--cv-dim);
}
`;

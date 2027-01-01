import './markdown.css';
import { defaultUrlTransform, Markdown as Words } from '@pierre/words/react';
import * as stylex from '@stylexjs/stylex';
import type { MouseEvent } from 'react';

import { color, font, screen } from '../tokens.stylex.ts';
import { useHighlighter } from './highlighter.ts';

const styles = stylex.create({
  text: {
    fontSize: { default: 15, [screen.phone]: 16 },
    lineHeight: '25px',
    // For markdown.css.
    '--ink': color.ink,
    '--muted': color.inkMuted,
    '--faint': color.inkFaint,
    '--link': color.sky,
    '--line': color.line,
    '--line-strong': color.lineStrong,
    '--side': color.side,
    '--code-ground': color.active,
    '--mono': font.mono,
  },
});

/** An image from elsewhere would tell its server who reads the chat, and the page's policy refuses it. Its address stays. */
const urlFor = (url: string, key: 'href' | 'src') => (key === 'src' ? null : defaultUrlTransform(url));
const CONTROLS = { code: { copy: true, download: false } };

const COPIED_MS = 1500;

/** The library copies. Its word for that isn't shown (markdown.css), so the button's icon says it. */
function showCopied({ target }: MouseEvent) {
  const button = target instanceof Element ? target.closest<HTMLElement>('[data-code-action]') : null;
  if (!button) return;
  button.dataset.copied = '';
  setTimeout(() => delete button.dataset.copied, COPIED_MS);
}

/** A text as its writer meant it: headings, lists, code. */
export function Markdown({ children, isLive }: { children: string; isLive?: boolean }) {
  const plugins = useHighlighter(children.includes('```'));

  return (
    <Words
      isAnimating={isLive === true}
      animated
      lineNumbers={false}
      controls={CONTROLS}
      plugins={plugins}
      urlTransform={urlFor}
      onClick={showCopied}
      {...stylex.props(styles.text)}
    >
      {children}
    </Words>
  );
}

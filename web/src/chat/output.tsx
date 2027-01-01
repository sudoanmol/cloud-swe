import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';

import { color, font, radius } from '../tokens.stylex.ts';

const styles = stylex.create({
  box: {
    paddingBlock: 10,
    paddingInline: 14,
    backgroundColor: color.side,
    borderRadius: radius.large,
    color: color.inkMuted,
  },
  text: {
    margin: 0,
    fontFamily: font.mono,
    fontSize: 12,
    lineHeight: '19px',
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  all: { maxHeight: 480, overflowY: 'auto', overscrollBehaviorY: 'none' },
  more: {
    marginTop: 8,
    borderRadius: 4,
    color: color.ink,
    cursor: 'default',
    fontSize: 12,
    fontWeight: 500,
    lineHeight: '18px',
    outlineColor: color.sky,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
  },
});

const SHOWN = 8;
// oxlint-disable-next-line no-control-regex -- what a command sends a terminal to colour its output.
const COLOURS = /\u001B\[[\d;?]*[A-Za-z]/g;

/** What a command printed or a tool answered: its end, or for what is read from the top its start, and all of it when asked. */
export function Output({ text, isStart }: { text: string; isStart?: boolean }) {
  const [isAll, setAll] = useState(false);
  const plain = text.replace(COLOURS, '').replaceAll('\r\n', '\n').replace(/^\n+/, '').trimEnd();
  const lines = plain.split('\n');
  // A line more is less than the button that would hide it.
  const isCut = lines.length > SHOWN + 2;
  const some = isStart ? lines.slice(0, SHOWN) : lines.slice(-SHOWN);
  if (plain === '') return null;

  return (
    <div {...stylex.props(styles.box)}>
      <pre {...stylex.props(styles.text, isAll && styles.all)}>{isCut && !isAll ? some.join('\n') : plain}</pre>
      {isCut && (
        <button type="button" onClick={() => setAll(!isAll)} {...stylex.props(styles.more)}>
          {isAll ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}

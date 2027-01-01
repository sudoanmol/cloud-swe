import * as stylex from '@stylexjs/stylex';
import { Link } from '@tanstack/react-router';

import type { SessionId } from '../data/ids.ts';
import { color } from '../tokens.stylex.ts';

const styles = stylex.create({
  link: {
    alignSelf: 'flex-start',
    borderRadius: 4,
    color: color.ink,
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '20px',
    outlineColor: color.sky,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    textDecorationColor: color.lineStrong,
    textDecorationLine: 'underline',
    textUnderlineOffset: 3,
  },
});

export function ChatLink({ id }: { id: SessionId }) {
  return (
    <Link to="/chats/$id" params={{ id }} {...stylex.props(styles.link)}>
      Open its chat
    </Link>
  );
}

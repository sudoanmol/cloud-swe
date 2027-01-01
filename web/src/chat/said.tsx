import * as stylex from '@stylexjs/stylex';
import { Link } from '@tanstack/react-router';
import { File } from 'lucide-react';
import { useState } from 'react';

import { sentPictureOf } from '../composer/draft.ts';
import { color, radius, screen } from '../tokens.stylex.ts';
import { sizeOf } from '../ui/size.ts';
import type { Said as Message } from './turns.ts';

const styles = stylex.create({
  column: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 },
  bubble: {
    maxWidth: { default: '82%', [screen.phone]: '88%' },
    paddingBlock: 10,
    paddingInline: 15,
    backgroundColor: color.active,
    borderRadius: radius.huge,
    fontSize: { default: 15, [screen.phone]: 16 },
    lineHeight: { default: '23px', [screen.phone]: '24px' },
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  cut: { display: '-webkit-box', overflow: 'hidden', WebkitBoxOrient: 'vertical', WebkitLineClamp: 12 },
  more: {
    borderRadius: 4,
    color: { default: color.inkMuted, ':hover': color.ink },
    cursor: 'default',
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '20px',
    outlineColor: color.sky,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
  },
  files: { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, maxWidth: '82%' },
  file: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    maxWidth: 280,
    height: 36,
    paddingInline: 12,
    borderColor: color.lineStrong,
    borderRadius: radius.large,
    borderStyle: 'solid',
    borderWidth: 1,
    fontSize: 13,
    fontWeight: 500,
  },
  icon: { flexShrink: 0, color: color.inkMuted },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  size: { flexShrink: 0, color: color.inkFaint, fontSize: 12, fontWeight: 400 },
  // Its height is known before the image is there, so nothing below it moves.
  image: {
    display: 'block',
    width: 'auto',
    maxWidth: '100%',
    height: 160,
    backgroundColor: color.side,
    borderColor: color.line,
    borderRadius: radius.large,
    borderStyle: 'solid',
    borderWidth: 1,
    objectFit: 'contain',
  },
  from: { color: color.inkFaint, fontSize: 12, lineHeight: '18px' },
  waits: { color: color.inkMuted, fontSize: 12, lineHeight: '18px' },
  link: { color: { default: color.inkMuted, ':hover': color.ink }, fontWeight: 500 },
});

const isLong = (text: string) => text.length > 1200 || text.split('\n').length > 16;

function Bubble({ text }: { text: string }) {
  const [isAll, setAll] = useState(false);
  if (!isLong(text)) return <p {...stylex.props(styles.bubble)}>{text}</p>;

  return (
    <>
      <div {...stylex.props(styles.bubble)}>
        <p {...stylex.props(!isAll && styles.cut)}>{text}</p>
      </div>
      <button type="button" onClick={() => setAll(!isAll)} {...stylex.props(styles.more)}>
        {isAll ? 'Show less' : 'Show all of it'}
      </button>
    </>
  );
}

type Props = { chat: string; said: Message; isWaiting: boolean };

/** What was said to the agent, and by whom when it was another agent. */
export function Said({ chat, said: { text, files, from }, isWaiting }: Props) {
  return (
    <div {...stylex.props(styles.column)}>
      {from && (
        <p {...stylex.props(styles.from)}>
          From{' '}
          <Link to="/chats/$id" params={{ id: from.sessionId }} {...stylex.props(styles.link)}>
            {from.title ?? 'another chat'}
          </Link>
        </p>
      )}
      {files.length > 0 && (
        <div {...stylex.props(styles.files)}>
          {files.map((file) => {
            const original = `/v1/sessions/${chat}/attachments/${encodeURIComponent(file.id)}/original`;
            const picture = file.picture ?? sentPictureOf(chat, file);

            return (
              <a key={file.id} href={original} target="_blank" rel="noreferrer" title={file.name}>
                {picture ? (
                  <img src={picture} alt={file.name} {...stylex.props(styles.image)} />
                ) : (
                  <span {...stylex.props(styles.file)}>
                    <File size={14} aria-hidden {...stylex.props(styles.icon)} />
                    <span {...stylex.props(styles.name)}>{file.name}</span>
                    <span {...stylex.props(styles.size)}>{sizeOf(file.bytes)}</span>
                  </span>
                )}
              </a>
            );
          })}
        </div>
      )}
      {text !== '' && <Bubble text={text} />}
      {isWaiting && <p {...stylex.props(styles.waits)}>Waiting to be read</p>}
    </div>
  );
}

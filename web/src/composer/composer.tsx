import * as stylex from '@stylexjs/stylex';
import { ArrowUp, Paperclip, X } from 'lucide-react';
import { type ClipboardEvent, type DragEvent, type ReactNode, useRef } from 'react';

import { color, radius, screen } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { showError } from '../ui/toast.ts';
import { readDraft, useDraft, writeDraft } from './draft.ts';
import { MOST_PICTURES, PICTURE_TYPES, type Picture, release, toPicture } from './pictures.ts';

const styles = stylex.create({
  // The strip shows from under the card.
  box: {
    width: '100%',
    backgroundColor: color.side,
    borderColor: { default: color.lineStrong, ':focus-within': color.inkFaint },
    borderRadius: radius.huge,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 1px 2px ${color.shadow}, 0 8px 24px -12px ${color.shadow}`,
    transitionDuration: '120ms',
    transitionProperty: 'border-color',
  },
  card: {
    backgroundColor: color.raised,
    borderRadius: 15,
  },
  overStrip: { boxShadow: `0 1px 0 ${color.line}` },
  text: {
    display: 'block',
    width: '100%',
    minHeight: { default: 76, [screen.phone]: 64 },
    maxHeight: '40vh',
    paddingBlock: '15px 10px',
    paddingInline: 17,
    overflowY: 'auto',
    fieldSizing: 'content',
    // iOS zooms the page into a field with smaller text.
    fontSize: { default: 15, [screen.phone]: 16 },
    lineHeight: '23px',
    outline: 'none',
    resize: 'none',
    '::placeholder': { color: color.inkFaint, opacity: 1 },
  },
  row: { display: 'flex', alignItems: 'center', gap: 2, minWidth: 0, paddingBlock: '0 9px', paddingInline: 9 },
  space: { flexGrow: 1 },
  send: { borderRadius: 9, marginLeft: 6 },
  strip: { display: 'flex', alignItems: 'center', gap: 2, minWidth: 0, paddingBlock: 6, paddingInline: 9 },
  pictures: { display: 'flex', flexWrap: 'wrap', gap: 10, paddingBlock: '14px 0', paddingInline: 16 },
  picture: { position: 'relative', width: 60, height: 60 },
  image: {
    display: 'block',
    width: 60,
    height: 60,
    borderColor: color.line,
    borderRadius: 10,
    borderStyle: 'solid',
    borderWidth: 1,
    objectFit: 'cover',
  },
  remove: {
    position: 'absolute',
    top: -6,
    right: -6,
    display: 'grid',
    placeItems: 'center',
    width: 20,
    height: 20,
    backgroundColor: color.solid,
    borderRadius: '50%',
    color: color.onSolid,
    // Larger for a finger than it looks.
    '::after': { content: '""', position: 'absolute', inset: -8 },
  },
});

const hasKeyboard = () => matchMedia('(pointer: fine)').matches;

type Props = {
  /** Whose draft it is. */
  chat: string;
  placeholder: string;
  /** Next to the button that sends. */
  tools?: ReactNode;
  /** Below, about where the work happens. */
  strip?: ReactNode;
  isFocused?: boolean;
};

/** Where a message to an agent is written. Nothing can be sent until there is a page that shows the chat. */
export function Composer({ chat, placeholder, tools, strip, isFocused }: Props) {
  const draft = useDraft(chat);
  const files = useRef<HTMLInputElement>(null);

  const attach = async (added: readonly File[]) => {
    const results = await Promise.allSettled(added.map(toPicture));
    const fresh = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const failed = results.find((result) => result.status === 'rejected');
    const now = readDraft(chat);
    const pictures = [...now.pictures, ...fresh];
    writeDraft(chat, { ...now, pictures: pictures.slice(0, MOST_PICTURES) });
    release(pictures.slice(MOST_PICTURES));
    if (failed) showError(failed.reason);
    if (pictures.length > MOST_PICTURES) showError(new Error(`A message takes ${MOST_PICTURES} images at most.`));
  };

  const remove = (picture: Picture) => {
    writeDraft(chat, { ...draft, pictures: draft.pictures.filter((one) => one !== picture) });
    release([picture]);
  };

  const onPaste = (event: ClipboardEvent) => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    event.preventDefault();
    void attach(pasted);
  };

  const onDrop = (event: DragEvent) => {
    const dropped = [...event.dataTransfer.files];
    if (dropped.length === 0) return;
    event.preventDefault();
    void attach(dropped);
  };

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- dropping is a shortcut for the paperclip.
    <form onDragOver={(event) => event.preventDefault()} onDrop={onDrop} {...stylex.props(styles.box)}>
      <div {...stylex.props(styles.card, strip !== undefined && styles.overStrip)}>
        {draft.pictures.length > 0 && (
          <ul {...stylex.props(styles.pictures)}>
            {draft.pictures.map((picture) => (
              <li key={picture.id} {...stylex.props(styles.picture)}>
                <img src={picture.url} alt={picture.name} {...stylex.props(styles.image)} />
                <button
                  type="button"
                  aria-label={`Remove ${picture.name}`}
                  onClick={() => remove(picture)}
                  {...stylex.props(styles.remove)}
                >
                  <X size={12} strokeWidth={2.5} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          aria-label={placeholder}
          placeholder={placeholder}
          rows={2}
          value={draft.text}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- writing is what the page is for. Only set where no keyboard slides in.
          autoFocus={isFocused === true && hasKeyboard()}
          onChange={({ target }) => writeDraft(chat, { ...draft, text: target.value })}
          onPaste={onPaste}
          {...stylex.props(styles.text)}
        />
        <div {...stylex.props(styles.row)}>
          <input
            ref={files}
            type="file"
            hidden
            multiple
            accept={PICTURE_TYPES}
            onChange={({ target }) => {
              void attach([...(target.files ?? [])]);
              target.value = '';
            }}
          />
          <IconButton label="Attach images" onClick={() => files.current?.click()}>
            <Paperclip size={17} aria-hidden />
          </IconButton>
          <span {...stylex.props(styles.space)} />
          {tools}
          <IconButton label="Send" tone="solid" type="submit" disabled style={styles.send}>
            <ArrowUp size={18} aria-hidden />
          </IconButton>
        </div>
      </div>
      {strip && <div {...stylex.props(styles.strip)}>{strip}</div>}
    </form>
  );
}

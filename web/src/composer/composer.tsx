import * as stylex from '@stylexjs/stylex';
import { ArrowUp, Paperclip } from 'lucide-react';
import { type ClipboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';

import { color, radius, screen } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { showError } from '../ui/toast.ts';
import { type Attached, readDraft, useDraft, writeDraft } from './draft.ts';
import { isLongPaste, MOST_TEXT, textFile } from './file.ts';
import { Files } from './files.tsx';
import { attach, checkKept, remove, retry } from './uploads.ts';

const styles = stylex.create({
  // The strip shows from under the card.
  box: {
    width: '100%',
    backgroundColor: color.side,
    borderColor: color.lineStrong,
    borderRadius: radius.huge,
    borderStyle: 'solid',
    borderWidth: 1,
    boxShadow: `0 1px 2px ${color.shadow}, 0 8px 24px -12px ${color.shadow}`,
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
    overscrollBehaviorY: 'none',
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
  dropping: { borderColor: color.sky },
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

function attachOrSay(chat: string, files: readonly File[]) {
  for (const problem of attach(chat, files)) showError(new Error(problem));
}

/** Whether a dialog is open over it. A file is then not meant for the message: it could be an environment's secrets. */
const isCovered = (form: HTMLFormElement | null) => Boolean(form?.closest('[aria-hidden=true], [inert]'));

const hasFiles = ({ dataTransfer }: DragEvent) => dataTransfer?.types.includes('Files') === true;

/** Takes files dropped anywhere on the page, where the browser would open them in its place. Says whether some are over it. */
function useDrop(chat: string) {
  const [isOver, setIsOver] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const listening = new AbortController();
    const { signal } = listening;

    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setIsOver(!isCovered(form.current));
    };

    // Without a target the pointer left the window.
    const onDragLeave = ({ relatedTarget }: DragEvent) => {
      if (!relatedTarget) setIsOver(false);
    };

    const onDrop = (event: DragEvent) => {
      if (!event.dataTransfer || !hasFiles(event)) return;
      event.preventDefault();
      setIsOver(false);
      if (isCovered(form.current)) return;
      const dropped = [...event.dataTransfer.items].filter(({ kind }) => kind === 'file');
      const files = dropped.filter((item) => item.webkitGetAsEntry()?.isDirectory !== true);
      attachOrSay(
        chat,
        files.flatMap((item) => item.getAsFile() ?? []),
      );
      if (files.length < dropped.length) showError(new Error('A folder can’t be attached. Zip it first.'));
    };

    window.addEventListener('dragover', onDragOver, { signal });
    window.addEventListener('dragleave', onDragLeave, { signal });
    window.addEventListener('drop', onDrop, { signal });

    return () => listening.abort();
  }, [chat]);

  return { form, isOver };
}

/** Where a message to an agent is written. Nothing can be sent until there is a page that shows the chat. */
export function Composer({ chat, placeholder, tools, strip, isFocused }: Props) {
  const draft = useDraft(chat);
  const picker = useRef<HTMLInputElement>(null);

  const { form, isOver } = useDrop(chat);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => checkKept(chat), [chat]);

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { clipboardData, currentTarget } = event;
    const text = clipboardData.getData('text/plain');
    const files = [...clipboardData.files];
    // An office program adds a picture of the text it copied. A browser's copy of an image has no text beside it.
    const isPicturedText =
      text !== '' && clipboardData.types.includes('text/html') && files.every(({ type }) => type.startsWith('image/'));

    if (files.length > 0 && !isPicturedText) {
      event.preventDefault();
      attachOrSay(chat, files);

      return;
    }

    const { value, selectionStart, selectionEnd } = currentTarget;
    if (!isLongPaste(text, value.length - (selectionEnd - selectionStart) + text.length)) return;
    event.preventDefault();
    const names = readDraft(chat).files.map(({ name }) => name);
    attachOrSay(chat, [textFile(text, names)]);
  };

  // The button that was pressed goes, and the focus with it.
  const keepFocus = () => {
    if (hasKeyboard()) field.current?.focus();
  };

  const onRemove = (file: Attached) => {
    remove(chat, file);
    keepFocus();
  };

  const onRetry = (file: Attached) => {
    retry(file.id);
    keepFocus();
  };

  return (
    <form ref={form} {...stylex.props(styles.box, isOver && styles.dropping)}>
      <div {...stylex.props(styles.card, strip !== undefined && styles.overStrip)}>
        {draft.files.length > 0 && <Files files={draft.files} onRemove={onRemove} onRetry={onRetry} />}
        <textarea
          ref={field}
          maxLength={MOST_TEXT}
          aria-label={placeholder}
          placeholder={placeholder}
          rows={2}
          value={draft.text}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- writing is what the page is for. Only set where no keyboard slides in.
          autoFocus={isFocused === true && hasKeyboard()}
          onChange={({ target }) => writeDraft(chat, { text: target.value })}
          onPaste={onPaste}
          {...stylex.props(styles.text)}
        />
        <div {...stylex.props(styles.row)}>
          <input
            ref={picker}
            type="file"
            hidden
            multiple
            onChange={({ target }) => {
              attachOrSay(chat, [...(target.files ?? [])]);
              target.value = '';
            }}
          />
          <IconButton label="Attach files" onClick={() => picker.current?.click()}>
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

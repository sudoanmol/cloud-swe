import type { Session } from '@cloud-swe/protocol';
import type { Changes, FileChange } from '@cloud-swe/protocol/changes';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, X } from 'lucide-react';
import { useState } from 'react';

import { useRemembered } from '../data/remembered.ts';
import { sidebarOpen } from '../sidebar/choices.ts';
import { color, font, screen } from '../tokens.stylex.ts';
import { Button, IconButton } from '../ui/button.tsx';
import { ChoiceMenu } from '../ui/picker.tsx';
import { changesQuery, refsQuery, type Scope } from './changes-query.ts';
import { Lines } from './lines.tsx';
import Patch from './patch.tsx';

const styles = stylex.create({
  panel: { display: 'flex', flexDirection: 'column', height: '100%', backgroundColor: color.ground },
  head: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 8,
    minHeight: 52,
    paddingInline: { default: '8px 12px', [screen.phone]: 6 },
    paddingTop: { default: 0, [screen.phone]: 'env(safe-area-inset-top)' },
  },
  // In the chat's place, beside the same buttons as its head.
  apart: { paddingInlineStart: { default: 8, [screen.narrow]: { default: 128, [screen.phone]: 6 } } },
  apartFull: { paddingInlineStart: { default: 128, [screen.phone]: 6 } },
  space: { flexGrow: 1 },
  back: { display: { default: 'none', [screen.narrow]: 'inline-flex' } },
  // Where there is room for both.
  wide: { display: { default: 'inline-flex', [screen.narrow]: 'none' } },
  list: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    paddingBottom: 'calc(20px + env(safe-area-inset-bottom))',
  },
  file: {
    position: 'sticky',
    zIndex: 1,
    top: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    minHeight: { default: 36, [screen.phone]: 44 },
    paddingInline: 16,
    backgroundColor: color.ground,
    cursor: 'default',
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
  },
  chevron: {
    flexShrink: 0,
    color: color.inkFaint,
    transitionDuration: '140ms',
    transitionProperty: 'transform',
  },
  turned: { transform: 'rotate(90deg)' },
  path: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    // Cut at its start: the end tells one file from another.
    direction: 'rtl',
    fontFamily: font.mono,
    fontSize: 12,
    lineHeight: '20px',
    textAlign: 'start',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  left: { direction: 'ltr', unicodeBidi: 'isolate' },
  start: { textAlign: 'left' },
  gone: { color: color.inkMuted, textDecorationLine: 'line-through' },
  said: { paddingBlock: 6, paddingInline: 38, color: color.inkMuted, fontSize: 13, lineHeight: '20px' },
  nothing: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 14,
    paddingBlock: 64,
    paddingInline: 32,
    color: color.inkMuted,
    fontSize: 14,
    lineHeight: '21px',
    textAlign: 'center',
  },
});

/** Files past this many changed lines start closed: a page full of them takes long to draw. */
const OPEN_LINES = 1500;

function openFirst(files: readonly FileChange[]) {
  let lines = 0;

  return new Set(
    files.flatMap(({ path, added, removed }) => {
      lines += (added ?? 0) + (removed ?? 0);

      return lines <= OPEN_LINES ? [path] : [];
    }),
  );
}

function whyNone({ binary, patch, patchTruncated }: FileChange) {
  if (binary) return 'Not a text file.';
  if (patch === null) return 'Too much changed to show this file here.';

  return patchTruncated ? 'Too much changed to show all of this file.' : undefined;
}

function File({ file, isOpenFirst }: { file: FileChange; isOpenFirst: boolean }) {
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- only how it starts.
  const [isOpen, setOpen] = useState(isOpenFirst);
  const { path, oldPath, status, added, removed, patch } = file;
  const why = whyNone(file);

  return (
    <section aria-label={path}>
      <button type="button" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)} {...stylex.props(styles.file)}>
        <ChevronRight size={14} aria-hidden {...stylex.props(styles.chevron, isOpen && styles.turned)} />
        <span title={path} {...stylex.props(styles.path, styles.start, status === 'deleted' && styles.gone)}>
          <bdi {...stylex.props(styles.left)}>{oldPath && oldPath !== path ? `${oldPath} → ${path}` : path}</bdi>
        </span>
        {added !== null && removed !== null && <Lines added={added} removed={removed} />}
      </button>
      {isOpen && patch?.includes('\n@@') && <Patch patch={patch} on="ground" />}
      {isOpen && why && <p {...stylex.props(styles.said)}>{why}</p>}
    </section>
  );
}

function Files({ changes: { head, files, totals }, scope }: { changes: Changes; scope: Scope }) {
  const open = openFirst(files);
  if (files.length === 0) return <p {...stylex.props(styles.nothing)}>Nothing changed.</p>;

  return (
    <>
      {files.map((file) => (
        <File key={`${head} ${scope} ${file.path}`} file={file} isOpenFirst={open.has(file.path)} />
      ))}
      {totals.files > files.length && (
        <p {...stylex.props(styles.said)}>And {totals.files - files.length} more files.</p>
      )}
    </>
  );
}

const nameOf = (ref: string | null | undefined) => ref?.replace(/^origin\//, '') ?? 'the main branch';

type Props = { session: Session; isFull: boolean; onResize: () => void; onClose: () => void };

/** Everything that the agent changed, beside the chat or in its place. */
export default function ChangesPanel({ session, isFull, onResize, onClose }: Props) {
  const [isSidebarOpen] = useRemembered(sidebarOpen);
  const [scope, setScope] = useState<Scope>('branch');
  const { data, error, isFetching, refetch } = useQuery(changesQuery(session, scope, true));
  const { data: refs } = useQuery(refsQuery(session));

  const options = [
    { value: 'branch', label: `Since ${nameOf(refs?.defaultBase)}` },
    { value: 'uncommitted', label: 'Not committed' },
    ...(refs?.commits.slice(0, 15) ?? []).map(({ sha, subject }) => ({ value: sha, label: subject })),
  ];

  return (
    <section aria-label="Changes" {...stylex.props(styles.panel)}>
      <header {...stylex.props(styles.head, !isSidebarOpen && (isFull ? styles.apartFull : styles.apart))}>
        <IconButton label="Back to the chat" onClick={onClose} style={styles.back}>
          <ChevronLeft size={22} aria-hidden />
        </IconButton>
        <ChoiceMenu
          label="Changes"
          options={options}
          value={scope}
          onPick={setScope}
          shown={options.find(({ value }) => value === scope)?.label ?? 'Changes'}
        />
        <span {...stylex.props(styles.space)} />
        {data && data.files.length > 0 && <Lines added={data.totals.added} removed={data.totals.removed} />}
        <IconButton label={isFull ? 'Minimize' : 'Maximize'} onClick={onResize} style={styles.wide}>
          {isFull ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
        </IconButton>
        <IconButton label="Close the changes" onClick={onClose} style={styles.wide}>
          <X size={17} aria-hidden />
        </IconButton>
      </header>
      <div {...stylex.props(styles.list)}>
        {error && (
          <div role="alert" {...stylex.props(styles.nothing)}>
            {error.message}
            <Button disabled={isFetching} onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        )}
        {!error && !data && <p {...stylex.props(styles.nothing)}>Reading the changes…</p>}
        {!error && data && <Files changes={data} scope={scope} />}
      </div>
    </section>
  );
}

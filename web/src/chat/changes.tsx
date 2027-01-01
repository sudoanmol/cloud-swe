import type { Session } from '@cloud-swe/protocol';
import type { Changes, FileChange } from '@cloud-swe/protocol/changes';
import * as stylex from '@stylexjs/stylex';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, ListTree, Maximize2, Minimize2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { isBoolean, remembered, useRemembered } from '../data/remembered.ts';
import { sidebarOpen } from '../sidebar/choices.ts';
import { color, font, screen } from '../tokens.stylex.ts';
import { Button, IconButton } from '../ui/button.tsx';
import { changesQuery, refsQuery, type Scope } from './changes-query.ts';
import { inTree, inTreeOrder } from './file-order.ts';
import { FileTree } from './file-tree.tsx';
import { Lines } from './lines.tsx';
import Patch from './patch.tsx';
import { ScopeMenu } from './scope-menu.tsx';

const treeOpen = remembered('file-tree-open', true, isBoolean);

/** The panel has room for the files beside what changed in them. */
const ROOMY = '@container (min-width: 480px)';

const styles = stylex.create({
  panel: {
    containerType: 'inline-size',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    backgroundColor: color.ground,
  },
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
  roomy: { display: { default: 'none', [ROOMY]: 'inline-flex' } },
  tight: { display: { default: 'inline-flex', [ROOMY]: 'none' } },
  on: { backgroundColor: color.active, color: color.ink },
  body: { position: 'relative', display: 'flex', flexGrow: 1, minHeight: 0 },
  // Beside the changes, or over them until a file is picked.
  tree: {
    position: { default: 'absolute', [ROOMY]: 'static' },
    zIndex: 2,
    inset: 0,
    flexShrink: 0,
    width: { default: 'auto', [ROOMY]: 'clamp(200px, 36%, 300px)' },
    paddingBottom: 'var(--below)',
    backgroundColor: color.ground,
    borderLeftColor: color.line,
    borderLeftStyle: 'solid',
    borderLeftWidth: { default: 0, [ROOMY]: 1 },
  },
  treeBeside: { display: { default: 'none', [ROOMY]: 'block' } },
  treeOver: { display: { default: 'block', [ROOMY]: 'none' } },
  list: {
    flexGrow: 1,
    minWidth: 0,
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    paddingBottom: 'calc(20px + var(--below))',
  },
  file: {
    position: 'sticky',
    zIndex: 1,
    top: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    width: '100%',
    minHeight: 36,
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
    flexGrow: 1,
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

type FileProps = { file: FileChange; isOpen: boolean; onTurn: (path: string, isOpen: boolean) => void };

function File({ file, isOpen, onTurn }: FileProps) {
  const { path, oldPath, status, added, removed, patch } = file;
  const why = whyNone(file);

  return (
    <section aria-label={path} data-path={path}>
      <button type="button" aria-expanded={isOpen} onClick={() => onTurn(path, !isOpen)} {...stylex.props(styles.file)}>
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

type FilesProps = { changes: Changes; isTreeOpen: boolean; isTreeOver: boolean; onPicked: () => void };

/** What changed in each file, and the files in their folders beside it. */
function Files({ changes: { files: given, totals }, isTreeOpen, isTreeOver, onPicked }: FilesProps) {
  const list = useRef<HTMLDivElement>(null);
  // What a person opened or closed.
  const [turned, setTurned] = useState<ReadonlyMap<string, boolean>>(new Map());
  const files = inTreeOrder(given);
  const open = openFirst(files);
  if (files.length === 0) return <p {...stylex.props(styles.nothing)}>Nothing changed.</p>;
  const turn = (path: string, isOpen: boolean) => setTurned((held) => new Map(held).set(path, isOpen));

  const pick = (path: string) => {
    // It has to have its height before it is scrolled to.
    flushSync(() => {
      turn(path, true);
      onPicked();
    });
    list.current?.querySelector(`[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'start' });
  };

  return (
    <>
      <div ref={list} {...stylex.props(styles.list)}>
        {files.map((file) => (
          <File key={file.path} file={file} isOpen={turned.get(file.path) ?? open.has(file.path)} onTurn={turn} />
        ))}
        {totals.files > files.length && (
          <p {...stylex.props(styles.said)}>And {totals.files - files.length} more files.</p>
        )}
      </div>
      {hasTree(files) && (isTreeOpen || isTreeOver) && (
        <div {...stylex.props(styles.tree, !isTreeOver && styles.treeBeside, !isTreeOpen && styles.treeOver)}>
          <FileTree
            key={files.map(({ path, status }) => `${status} ${path}`).join('\n')}
            files={inTree(files)}
            onPick={pick}
          />
        </div>
      )}
    </>
  );
}

/** One file is found without it. */
const hasTree = (files: readonly FileChange[]) => files.length > 1;

type FilesButtonProps = { isOn: boolean; onTurn: (isOn: boolean) => void; style: stylex.StyleXStyles };

function FilesButton({ isOn, onTurn, style }: FilesButtonProps) {
  return (
    <IconButton label="Files" aria-pressed={isOn} onClick={() => onTurn(!isOn)} style={[style, isOn && styles.on]}>
      <ListTree size={16} aria-hidden />
    </IconButton>
  );
}

type FailedProps = { why: string; isTrying: boolean; onTry: () => void };

function Failed({ why, isTrying, onTry }: FailedProps) {
  return (
    <div role="alert" {...stylex.props(styles.nothing)}>
      {why}
      <Button disabled={isTrying} onClick={onTry}>
        Try again
      </Button>
    </div>
  );
}

type Props = { session: Session; isFull: boolean; onResize: () => void; onClose: () => void };

/** Everything that the agent changed, beside the chat or in its place. */
export default function ChangesPanel({ session, isFull, onResize, onClose }: Props) {
  const [isSidebarOpen] = useRemembered(sidebarOpen);
  const [scope, setScope] = useState<Scope>('branch');
  const { data, error, isFetching, refetch } = useQuery(changesQuery(session, scope, true));
  const { data: refs } = useQuery(refsQuery(session));

  const [isTreeOpen, setTreeOpen] = useRemembered(treeOpen);
  // Without room for both, the files are only there to pick one.
  const [isTreeOver, setTreeOver] = useState(false);

  return (
    <section aria-label="Changes" {...stylex.props(styles.panel)}>
      <header {...stylex.props(styles.head, !isSidebarOpen && (isFull ? styles.apartFull : styles.apart))}>
        <IconButton label="Back to the chat" onClick={onClose} style={styles.back}>
          <ChevronLeft size={20} aria-hidden />
        </IconButton>
        <ScopeMenu refs={refs} scope={scope} onPick={setScope} />
        <span {...stylex.props(styles.space)} />
        {data && data.files.length > 0 && <Lines added={data.totals.added} removed={data.totals.removed} />}
        {data && !error && hasTree(data.files) && (
          <>
            <FilesButton isOn={isTreeOpen} onTurn={setTreeOpen} style={styles.roomy} />
            <FilesButton isOn={isTreeOver} onTurn={setTreeOver} style={styles.tight} />
          </>
        )}
        <IconButton label={isFull ? 'Minimize' : 'Maximize'} onClick={onResize} style={styles.wide}>
          {isFull ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
        </IconButton>
        <IconButton label="Close the changes" onClick={onClose} style={styles.wide}>
          <X size={17} aria-hidden />
        </IconButton>
      </header>
      <div {...stylex.props(styles.body)}>
        {error && <Failed why={error.message} isTrying={isFetching} onTry={() => void refetch()} />}
        {!error && !data && <p {...stylex.props(styles.nothing)}>Reading the changes…</p>}
        {!error && data && (
          <Files
            key={`${data.head} ${scope}`}
            changes={data}
            isTreeOpen={isTreeOpen}
            isTreeOver={isTreeOver}
            onPicked={() => setTreeOver(false)}
          />
        )}
      </div>
    </section>
  );
}

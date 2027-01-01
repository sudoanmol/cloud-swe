import * as stylex from '@stylexjs/stylex';
import { File, LoaderCircle, RotateCw, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { color, font, radius } from '../tokens.stylex.ts';
import type { Attached } from './draft.ts';

const STILL = '@media (prefers-reduced-motion: reduce)';
const TILE = 60;
const turn = stylex.keyframes({ to: { transform: 'rotate(1turn)' } });
const appear = stylex.keyframes({ from: { opacity: 0 } });

const styles = stylex.create({
  // One line, however many there are. The space around lets the buttons stand over the corners.
  list: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    paddingBlock: '14px 4px',
    paddingInline: 16,
    overflowX: 'auto',
    overscrollBehaviorX: 'none',
    scrollbarWidth: 'thin',
  },
  // The margin keeps its button in sight where the list scrolls to it.
  item: { position: 'relative', flexShrink: 0, scrollMarginInline: 16 },
  tile: {
    display: 'block',
    width: TILE,
    height: TILE,
    borderColor: color.line,
    borderRadius: 10,
    borderStyle: 'solid',
    borderWidth: 1,
    objectFit: 'cover',
  },
  // White on dark in both themes: it lies on a photo.
  over: {
    position: 'absolute',
    inset: 0,
    display: 'grid',
    placeItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    borderRadius: 10,
    color: '#ffffff',
    fontSize: 12,
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 500,
  },
  // Most waits are over before it shows.
  late: { animationDelay: '300ms', animationDuration: '150ms', animationFillMode: 'backwards', animationName: appear },
  spinner: {
    display: 'block',
    animationDuration: '900ms',
    animationIterationCount: 'infinite',
    animationName: { default: turn, [STILL]: 'none' },
    animationTimingFunction: 'linear',
  },
  chip: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    width: 216,
    height: TILE,
    paddingInline: 12,
    borderColor: color.line,
    borderRadius: 10,
    borderStyle: 'solid',
    borderWidth: 1,
    color: color.inkMuted,
  },
  failed: { width: 280, height: 'auto', minHeight: TILE, paddingBlock: 9 },
  icon: { flexShrink: 0 },
  words: { flexGrow: 1, minWidth: 0 },
  name: {
    overflow: 'hidden',
    color: color.ink,
    fontSize: 13,
    fontWeight: 500,
    lineHeight: '18px',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  detail: { fontSize: 12, fontVariantNumeric: 'tabular-nums', lineHeight: '17px' },
  problem: { color: color.danger },
  retry: {
    position: 'relative',
    // Over the edge of the button that removes, which reaches down to here.
    zIndex: 2,
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    gap: 5,
    paddingBlock: 5,
    paddingInline: 8,
    backgroundColor: { default: color.hover, ':hover': color.active },
    borderRadius: radius.small,
    color: color.ink,
    fontFamily: font.sans,
    fontSize: 12,
    fontWeight: 500,
    '::after': { content: '""', position: 'absolute', inset: '-8px 0 -8px -8px' },
  },
  remove: {
    position: 'absolute',
    zIndex: 1,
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

/** In the units of the limit: 50 MB is 50 × 1024 × 1024. */
function sizeOf(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, 'KB'] : [bytes / 1024 ** 2, 'MB'];

  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

function Busy({ percent, size }: { percent: number | undefined; size: number }) {
  // All of it sent is not yet all of it stored.
  if (percent !== undefined && percent < 100) return `${percent}%`;

  return (
    <span {...stylex.props(styles.late)}>
      <LoaderCircle size={size} aria-hidden {...stylex.props(styles.spinner)} />
    </span>
  );
}

function Chip({ file, onRetry }: { file: Attached; onRetry: (file: Attached) => void }) {
  const { name, bytes, upload } = file;
  const isFailed = upload.kind === 'failed';

  return (
    <div {...stylex.props(styles.chip, isFailed && styles.failed)}>
      <File size={18} aria-hidden {...stylex.props(styles.icon)} />
      <div role={isFailed ? 'alert' : undefined} {...stylex.props(styles.words)}>
        <div title={name} {...stylex.props(styles.name)}>
          {name}
        </div>
        <div {...stylex.props(styles.detail, isFailed && styles.problem)}>
          {isFailed ? upload.message : sizeOf(bytes)}
        </div>
      </div>
      {upload.kind === 'busy' && (
        <span {...stylex.props(styles.detail)}>
          <Busy percent={upload.percent} size={16} />
        </span>
      )}
      {isFailed && upload.canRetry && (
        <button
          type="button"
          aria-label={`Retry ${name}`}
          onClick={() => onRetry(file)}
          {...stylex.props(styles.retry)}
        >
          <RotateCw size={12} aria-hidden />
          Retry
        </button>
      )}
    </div>
  );
}

function Tile({ file }: { file: Attached }) {
  const { name, picture, upload } = file;

  return (
    <>
      {picture ? (
        <img src={picture} alt={name} title={name} {...stylex.props(styles.tile)} />
      ) : (
        <div title={name} {...stylex.props(styles.tile)} />
      )}
      {upload.kind === 'busy' && (
        <span {...stylex.props(styles.over, upload.percent === undefined && styles.late)}>
          <Busy percent={upload.percent} size={18} />
        </span>
      )}
    </>
  );
}

type Acts = { onRemove: (file: Attached) => void; onRetry: (file: Attached) => void };

function Item({ file, onRemove, onRetry }: Acts & { file: Attached }) {
  const item = useRef<HTMLLIElement>(null);
  const { kind, name, upload } = file;
  const isFailed = upload.kind === 'failed';

  // The line scrolls, and a new file or one that failed must not go unseen.
  useEffect(() => {
    item.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [isFailed]);

  return (
    <li ref={item} aria-busy={upload.kind === 'busy'} {...stylex.props(styles.item)}>
      {kind === 'image' && !isFailed ? <Tile file={file} /> : <Chip file={file} onRetry={onRetry} />}
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={() => onRemove(file)}
        {...stylex.props(styles.remove)}
      >
        <X size={12} strokeWidth={2.5} aria-hidden />
      </button>
    </li>
  );
}

/** The files of a message that isn't sent yet, each with how far it is. */
export function Files({ files, onRemove, onRetry }: Acts & { files: readonly Attached[] }) {
  return (
    <ul aria-label="Attached files" {...stylex.props(styles.list)}>
      {files.map((file) => (
        <Item key={file.id} file={file} onRemove={onRemove} onRetry={onRetry} />
      ))}
    </ul>
  );
}

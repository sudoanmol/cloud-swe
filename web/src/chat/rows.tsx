// The quiet rows of the transcript: what was done, and what opens under it.

import * as stylex from '@stylexjs/stylex';
import {
  AppWindow,
  BookOpen,
  Bot,
  Brain,
  ChevronRight,
  FileText,
  GitBranch,
  Globe,
  KeyRound,
  type LucideIcon,
  Pencil,
  Plug,
  SquareTerminal,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { color, font, radius, screen } from '../tokens.stylex.ts';
import { useSeconds } from '../ui/seconds.ts';
import { shimmer } from '../ui/shimmer.ts';
import { Lines } from './lines.tsx';
import { lasted, type StepIcon, type StepView } from './steps.ts';

const styles = stylex.create({
  // Its words begin where the text does, and the hover reaches past them.
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    maxWidth: '100%',
    minWidth: 0,
    minHeight: { default: 28, [screen.phone]: 34 },
    borderRadius: radius.small,
    color: color.inkMuted,
    cursor: 'default',
    fontSize: 13,
    lineHeight: '20px',
    outlineColor: color.sky,
    outlineOffset: 3,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    touchAction: 'manipulation',
  },
  opens: { color: { default: color.inkMuted, [screen.pointer]: { default: color.inkMuted, ':hover': color.ink } } },
  open: { color: color.ink },
  strong: { fontWeight: 500 },
  icon: { flexShrink: 0, color: color.inkFaint },
  words: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  verb: { flexShrink: 0 },
  detail: { minWidth: 0, overflow: 'hidden', color: color.ink, textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  code: { color: 'inherit', fontFamily: font.mono, fontSize: 12 },
  end: {
    flexShrink: 1e4,
    minWidth: 0,
    overflow: 'hidden',
    color: color.inkFaint,
    fontSize: 12,
    fontVariantNumeric: 'tabular-nums',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  count: { flexShrink: 0, whiteSpace: 'nowrap' },
  bad: { flexShrink: 1, color: color.danger },
  chevron: {
    flexShrink: 0,
    color: color.inkFaint,
    transitionDuration: '140ms',
    transitionProperty: 'transform',
  },
  turned: { transform: 'rotate(90deg)' },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    paddingBlock: '4px 10px',
    paddingInlineStart: { default: 22, [screen.phone]: 0 },
  },
});

const ICONS: Record<StepIcon, LucideIcon> = {
  thought: Brain,
  file: FileText,
  web: Globe,
  git: GitBranch,
  skill: BookOpen,
  plug: Plug,
  terminal: SquareTerminal,
  edit: Pencil,
  subagent: Bot,
  page: AppWindow,
  tool: Wrench,
  key: KeyRound,
};

/** For how long something has gone on. */
export function Elapsed({ since }: { since: string }) {
  const now = useSeconds();

  return <>{lasted(now - Date.parse(since))}</>;
}

type FoldProps = {
  label: string;
  /** How many of the things in it went wrong. */
  failed?: number;
  isStrong?: boolean;
  isOpenFirst?: boolean;
  children?: (() => ReactNode) | undefined;
};

/** A row that says what is in it, and opens when there is something. */
export function Fold({ label, failed, isStrong, isOpenFirst, children }: FoldProps) {
  const [isOpen, setOpen] = useState(isOpenFirst === true);
  if (!children) return <div {...stylex.props(styles.row, isStrong && styles.strong)}>{label}</div>;

  return (
    <div>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
        {...stylex.props(styles.row, styles.opens, isStrong && styles.strong, isOpen && styles.open)}
      >
        <span {...stylex.props(styles.words)}>{label}</span>
        {failed !== undefined && failed > 0 && <span {...stylex.props(styles.bad, styles.count)}>{failed} failed</span>}
        <ChevronRight size={14} aria-hidden {...stylex.props(styles.chevron, isOpen && styles.turned)} />
      </button>
      {isOpen && children()}
    </div>
  );
}

type RowProps = {
  view: Pick<StepView, 'icon' | 'verb' | 'detail'> &
    Partial<Pick<StepView, 'isCode' | 'isRunning' | 'hasFailed' | 'lines'>> & { end?: ReactNode };
  /** What it opens, when there is more to see. */
  children?: (() => ReactNode) | undefined;
  onIntent?: () => void;
};

/** One thing that was done. */
export function Row({ view, children, onIntent }: RowProps) {
  const [isOpen, setOpen] = useState(false);
  const { icon, verb, detail, isCode, isRunning, hasFailed, lines, end } = view;
  const Icon = ICONS[icon];

  const words = (
    <>
      <Icon size={14} aria-hidden {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.verb, isRunning && shimmer.words)}>{verb}</span>
      {detail !== '' && (
        <span {...stylex.props(styles.detail, isCode && styles.code, isRunning && shimmer.words)}>{detail}</span>
      )}
      {lines && <Lines added={lines.added} removed={lines.removed} />}
      {end !== undefined && <span {...stylex.props(styles.end, hasFailed && styles.bad)}>{end}</span>}
    </>
  );

  if (!children) return <div {...stylex.props(styles.row)}>{words}</div>;

  return (
    <div>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
        onPointerEnter={onIntent}
        onFocus={onIntent}
        {...stylex.props(styles.row, styles.opens, isOpen && styles.open)}
      >
        {words}
      </button>
      {isOpen && <div {...stylex.props(styles.body)}>{children()}</div>}
    </div>
  );
}

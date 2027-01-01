import * as stylex from '@stylexjs/stylex';
import { BookMarked, Braces, ChevronDown, GitBranch } from 'lucide-react';
import type { ReactNode } from 'react';

import { repoName } from '../data/repo-name.ts';
import { pickerLook } from '../ui/picker-look.ts';
import { useChosenEnvironment, useChosenRepo } from './chosen-places.ts';

const styles = stylex.create({
  line: { flexGrow: 1, gap: 10 },
  part: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
  icon: { flexShrink: 0 },
  text: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // What gives way first when the names don't fit. Each keeps its icon and a few letters. The numbers are far apart
  // because all three give way at once, and less than a pixel already costs a name its last letters.
  first: { flexShrink: 1e8, minWidth: 52, opacity: 0.75 },
  second: { flexShrink: 1e4, minWidth: 52, opacity: 0.75 },
  chevron: { flexShrink: 0, marginInlineStart: 'auto', opacity: 0.65 },
});

type PartProps = { icon: ReactNode; children: string; style?: stylex.StyleXStyles };

function Part({ icon, children, style }: PartProps) {
  return (
    <span {...stylex.props(styles.part, style)}>
      <span {...stylex.props(styles.part, styles.icon)}>{icon}</span>
      <span {...stylex.props(styles.text)}>{children}</span>
    </span>
  );
}

/** Where the next chat works, in one line for a phone. A press opens all of it. */
export function PlaceLine({ isOpen, onPress }: { isOpen: boolean; onPress: () => void }) {
  const repo = useChosenRepo();
  const environment = useChosenEnvironment();
  // Whose it is shows in the list, and here it would take the room of what tells one from another.
  const name = repo ? repoName(repo.url) : 'No repository';
  const all = [name, repo?.branch, environment].filter(Boolean).join(', ');

  return (
    <button
      type="button"
      aria-label={`Where to work: ${all}`}
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      onClick={onPress}
      {...stylex.props(pickerLook.button, styles.line)}
    >
      <Part icon={<BookMarked size={14} aria-hidden />}>{name}</Part>
      {repo?.branch && (
        <Part icon={<GitBranch size={14} aria-hidden />} style={styles.first}>
          {repo.branch}
        </Part>
      )}
      {environment && (
        <Part icon={<Braces size={14} aria-hidden />} style={styles.second}>
          {environment}
        </Part>
      )}
      <ChevronDown size={14} aria-hidden {...stylex.props(styles.chevron)} />
    </button>
  );
}

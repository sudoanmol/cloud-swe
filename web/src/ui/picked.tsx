import * as stylex from '@stylexjs/stylex';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

const styles = stylex.create({
  icon: { display: 'flex', flexShrink: 0 },
  text: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  chevron: { flexShrink: 0, opacity: 0.65 },
});

/** What a picker's button shows: what is picked, and that there is more. */
export function Picked({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <>
      {icon && <span {...stylex.props(styles.icon)}>{icon}</span>}
      <span {...stylex.props(styles.text)}>{children}</span>
      <ChevronDown size={14} aria-hidden {...stylex.props(styles.chevron)} />
    </>
  );
}

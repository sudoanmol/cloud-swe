import * as stylex from '@stylexjs/stylex';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

import { color, screen } from '../tokens.stylex.ts';

const styles = stylex.create({
  icon: { display: 'flex', flexShrink: 0 },
  label: { flexShrink: 0, color: color.inkMuted, fontWeight: 400 },
  text: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  end: { flexGrow: 1, textAlign: 'end' },
  onComputer: { display: { default: 'inline', [screen.phone]: 'none' } },
  chevron: { flexShrink: 0, opacity: 0.65 },
});

type Props = {
  label: string;
  icon?: ReactNode;
  isRow?: boolean;
  isBrief?: boolean;
  isIcon?: boolean;
  children: ReactNode;
};

/**
 * What a picker's button shows: what is picked, and that there is more. A row also says what is picked there, and a brief
 * one has only its icon on a phone.
 */
export function Picked({ label, icon, isRow, isBrief, isIcon, children }: Props) {
  if (isIcon) return icon;

  return (
    <>
      {isRow && <span {...stylex.props(styles.label)}>{label}</span>}
      {icon && !isRow && <span {...stylex.props(styles.icon)}>{icon}</span>}
      <span {...stylex.props(styles.text, isRow && styles.end, isBrief && styles.onComputer)}>{children}</span>
      <ChevronDown size={14} aria-hidden {...stylex.props(styles.chevron)} />
    </>
  );
}

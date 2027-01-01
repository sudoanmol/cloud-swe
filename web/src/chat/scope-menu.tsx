import { Menu } from '@base-ui/react/menu';
import type { GitRefs } from '@cloud-swe/protocol/changes';
import * as stylex from '@stylexjs/stylex';
import { Check, ChevronRight } from 'lucide-react';

import { color, font } from '../tokens.stylex.ts';
import { useIsPhone } from '../ui/phone.ts';
import { Picked } from '../ui/picked.tsx';
import { pickerLook } from '../ui/picker-look.ts';
import { popup } from '../ui/popup.ts';
import { ago, useNow } from '../ui/time.ts';
import type { Scope } from './changes-query.ts';

const styles = stylex.create({
  open: { backgroundColor: { ':is([data-popup-open])': color.active } },
  commits: { width: 400 },
  commit: { gap: 12 },
  picked: { backgroundColor: color.active },
  hash: { fontFamily: font.mono },
  age: { minWidth: 24, fontVariantNumeric: 'tabular-nums', textAlign: 'end' },
});

const nameOf = (ref: string | null | undefined) => ref?.replace(/^origin\//, '') ?? 'the main branch';
/** As long as Git itself shows it. */
const short = (sha: string) => sha.slice(0, 7);

type CommitsProps = { commits: GitRefs['commits']; scope: Scope };

/** The newest commits, one of which can be looked at alone. */
function Commits({ commits, scope }: CommitsProps) {
  const isPhone = useIsPhone();
  const now = useNow();
  const picked = commits.find(({ sha }) => sha === scope);

  return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger
        disabled={commits.length === 0}
        {...stylex.props(popup.item, styles.open, picked && styles.picked)}
      >
        <span {...stylex.props(popup.text)}>Commits</span>
        <span {...stylex.props(popup.hint, picked && styles.hash)}>{picked ? short(picked.sha) : commits.length}</span>
        <span {...stylex.props(popup.icon)}>
          <ChevronRight size={14} aria-hidden />
        </span>
      </Menu.SubmenuTrigger>
      <Menu.Portal>
        <Menu.Positioner
          side={isPhone ? 'bottom' : 'right'}
          align="start"
          sideOffset={isPhone ? 4 : 6}
          alignOffset={isPhone ? 0 : -5}
          collisionPadding={10}
          {...stylex.props(popup.place)}
        >
          <Menu.Popup {...stylex.props(popup.box, styles.commits)}>
            <div {...stylex.props(popup.list)}>
              {commits.map(({ sha, subject, committedAt }) => (
                <Menu.RadioItem
                  key={sha}
                  value={sha}
                  closeOnClick
                  title={subject}
                  {...stylex.props(popup.item, styles.commit, sha === scope && styles.picked)}
                >
                  <span {...stylex.props(popup.text)}>{subject}</span>
                  <span {...stylex.props(popup.hint, styles.age)}>{ago(committedAt, now)}</span>
                  <span {...stylex.props(popup.hint, styles.hash)}>{short(sha)}</span>
                </Menu.RadioItem>
              ))}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  );
}

type Props = { refs: GitRefs | undefined; scope: Scope; onPick: (scope: Scope) => void };

/** Which changes are shown: all of the branch, what isn't committed, or those of one commit. */
export function ScopeMenu({ refs, scope, onPick }: Props) {
  const commits = refs?.commits ?? [];

  const whole = [
    { value: 'branch', label: `Since ${nameOf(refs?.defaultBase)}` },
    { value: 'uncommitted', label: 'Not committed' },
  ];

  const shown =
    whole.find(({ value }) => value === scope)?.label ?? commits.find(({ sha }) => sha === scope)?.subject ?? 'Changes';

  return (
    <Menu.Root modal={false}>
      <Menu.Trigger aria-label={`Changes: ${shown}`} title="Changes" {...stylex.props(pickerLook.button)}>
        <Picked label="Changes">{shown}</Picked>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="start" sideOffset={6} collisionPadding={10} {...stylex.props(popup.place)}>
          <Menu.Popup {...stylex.props(popup.box, popup.narrow)}>
            <Menu.RadioGroup
              value={scope}
              onValueChange={(picked) => onPick(String(picked))}
              {...stylex.props(popup.list)}
            >
              {whole.map(({ value, label }) => (
                <Menu.RadioItem key={value} value={value} closeOnClick {...stylex.props(popup.item)}>
                  <span {...stylex.props(popup.text)}>{label}</span>
                  <Menu.RadioItemIndicator {...stylex.props(popup.icon)}>
                    <Check size={15} aria-hidden />
                  </Menu.RadioItemIndicator>
                </Menu.RadioItem>
              ))}
              <Commits commits={commits} scope={scope} />
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

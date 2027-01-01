import { Tabs } from '@base-ui/react/tabs';
import * as stylex from '@stylexjs/stylex';

import { GitHubAccess } from '../setup/github-step.tsx';
import { Providers } from '../setup/model-step.tsx';
import { color, radius, screen } from '../tokens.stylex.ts';
import { Dialog } from '../ui/dialog.tsx';
import { useIsPhone } from '../ui/phone.ts';
import { Account } from './account.tsx';
import { isSection, type Section, SECTIONS } from './sections.ts';

const styles = stylex.create({
  // Beside the section, and above it on a phone.
  both: {
    display: 'flex',
    flexDirection: { default: 'row', [screen.phone]: 'column' },
    flexGrow: 1,
    minHeight: 0,
  },
  tabs: {
    display: 'flex',
    flexDirection: { default: 'column', [screen.phone]: 'row' },
    flexShrink: 0,
    gap: 2,
    width: { default: 168, [screen.phone]: 'auto' },
    paddingBlock: { default: '2px 12px', [screen.phone]: '0 12px' },
    paddingInline: 12,
  },
  tab: {
    display: 'flex',
    alignItems: 'center',
    height: 32,
    paddingInline: 10,
    backgroundColor: {
      default: 'transparent',
      ':is([data-active])': color.active,
      [screen.pointer]: { default: 'transparent', ':hover': color.hover, ':is([data-active])': color.active },
    },
    borderRadius: radius.medium,
    color: { default: color.inkMuted, ':is([data-active])': color.ink },
    cursor: 'default',
    fontSize: 13,
    fontWeight: 500,
    outlineColor: color.sky,
    outlineOffset: -2,
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    userSelect: 'none',
  },
  section: {
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehaviorY: 'none',
    outline: 'none',
    paddingBlock: { default: '2px 24px', [screen.phone]: '2px calc(20px + env(safe-area-inset-bottom))' },
    paddingInline: { default: '8px 20px', [screen.phone]: 16 },
  },
});

type Props = {
  section: Section;
  isOpen: boolean;
  onSection: (section: Section) => void;
  onClose: () => void;
};

const NAMES = Object.entries(SECTIONS);

/** What the setup asked for, to look at and change later, and the account. */
export default function Settings({ section, isOpen, onSection, onClose }: Props) {
  const isPhone = useIsPhone();

  return (
    <Dialog title="Settings" size="tall" isOpen={isOpen} onClose={onClose}>
      <Tabs.Root
        value={section}
        onValueChange={(next) => isSection(next) && onSection(next)}
        orientation={isPhone ? 'horizontal' : 'vertical'}
        {...stylex.props(styles.both)}
      >
        <Tabs.List activateOnFocus aria-label="Settings" {...stylex.props(styles.tabs)}>
          {NAMES.map(([key, name]) => (
            <Tabs.Tab key={key} value={key} {...stylex.props(styles.tab)}>
              {name}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="github" {...stylex.props(styles.section)}>
          <GitHubAccess />
        </Tabs.Panel>
        <Tabs.Panel value="models" {...stylex.props(styles.section)}>
          <Providers />
        </Tabs.Panel>
        <Tabs.Panel value="account" {...stylex.props(styles.section)}>
          <Account />
        </Tabs.Panel>
      </Tabs.Root>
    </Dialog>
  );
}

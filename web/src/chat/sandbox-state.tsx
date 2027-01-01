import { Popover } from '@base-ui/react/popover';
import * as stylex from '@stylexjs/stylex';
import { Box } from 'lucide-react';

import { color } from '../tokens.stylex.ts';
import { buttonLook } from '../ui/button-look.ts';
import { popup } from '../ui/popup.ts';
import { useNow } from '../ui/time.ts';
import { type SandboxFacts, sandboxOf } from './sandbox.ts';

const styles = stylex.create({
  dot: {
    position: 'absolute',
    right: 5,
    bottom: 5,
    width: 11,
    height: 11,
    borderColor: color.ground,
    borderRadius: '50%',
    borderStyle: 'solid',
    borderWidth: 2,
  },
  awake: { backgroundColor: color.done },
  coming: { backgroundColor: color.attention },
  failing: { backgroundColor: color.danger },
  // Hollow, so it isn't the colour alone that tells it from the others.
  resting: { backgroundColor: color.ground, boxShadow: `inset 0 0 0 1.5px ${color.inkFaint}` },
  card: { display: 'flex', flexDirection: 'column', gap: 3, padding: 13, fontSize: 13, lineHeight: '18px' },
  name: { fontWeight: 550 },
  about: { color: color.inkMuted },
});

/**
 * Whether the chat's sandbox is awake. The live socket keeps it current, and looking at it wakes nothing. What it takes
 * is apart because every change in the chat brings a new `workspace`, which would draw this again.
 */
export default function SandboxState(sandbox: SandboxFacts) {
  const { tone, name, about } = sandboxOf(sandbox, useNow());

  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={80}
        closeDelay={120}
        aria-label={`Sandbox: ${name}`}
        {...stylex.props(buttonLook({ tone: 'ghost', size: 'icon' }))}
      >
        <Box size={17} aria-hidden />
        <span {...stylex.props(styles.dot, styles[tone])} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={10}
          {...stylex.props(popup.place)}
        >
          <Popover.Popup aria-label="Sandbox" {...stylex.props(popup.box, popup.medium, styles.card)}>
            <span {...stylex.props(styles.name)}>{name}</span>
            {about && <span {...stylex.props(styles.about)}>{about}</span>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

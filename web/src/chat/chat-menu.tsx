import { Menu } from '@base-ui/react/menu';
import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation } from '@tanstack/react-query';
import { CircleCheck, Ellipsis, Trash2, Undo2 } from 'lucide-react';

import { preloadDelete, settle, unsettle } from '../sidebar/acts.ts';
import { isWorking } from '../sidebar/groups.ts';
import { color, screen } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { popup } from '../ui/popup.ts';
import { baseOf } from './changes-query.ts';
import { repoName } from './names.ts';

const styles = stylex.create({
  facts: { paddingBlock: 6, paddingInline: 9, color: color.inkMuted, fontSize: 13, lineHeight: '22px' },
  fact: { display: 'flex', justifyContent: 'space-between', gap: 16 },
  value: { minWidth: 0, overflow: 'hidden', color: color.ink, textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // Elsewhere the prompt box says it.
  onPhone: { display: { default: 'none', [screen.phone]: 'flex' } },
});

type Props = { session: Session; isOpenFirst: boolean; onDelete: () => void };

/** What can be done with a chat, and what it has cost. */
export default function ChatMenu({ session, isOpenFirst, onDelete }: Props) {
  const { id, settledAt, usage, environment } = session;
  const isSettled = settledAt !== null;
  const repo = baseOf(session);
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate } = useMutation({ mutationFn: isSettled ? unsettle : settle });

  return (
    <Menu.Root modal={false} defaultOpen={isOpenFirst}>
      <Menu.Trigger render={<IconButton label="More" />}>
        <Ellipsis size={17} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={6} collisionPadding={10} {...stylex.props(popup.place)}>
          <Menu.Popup {...stylex.props(popup.box, popup.narrow)}>
            <div {...stylex.props(popup.list)}>
              {!isWorking(session) && (
                <>
                  <Menu.Item onClick={() => mutate(id)} {...stylex.props(popup.item)}>
                    <span {...stylex.props(popup.icon)}>
                      {isSettled ? <Undo2 size={15} aria-hidden /> : <CircleCheck size={15} aria-hidden />}
                    </span>
                    {isSettled ? 'Move back to the open chats' : 'Settle'}
                  </Menu.Item>
                  <Menu.Item
                    onClick={onDelete}
                    onPointerEnter={preloadDelete}
                    onFocus={preloadDelete}
                    {...stylex.props(popup.item)}
                  >
                    <span {...stylex.props(popup.icon)}>
                      <Trash2 size={15} aria-hidden />
                    </span>
                    Delete
                  </Menu.Item>
                  <Menu.Separator {...stylex.props(popup.line)} />
                </>
              )}
              <div {...stylex.props(styles.facts)}>
                {repo && (
                  <div {...stylex.props(styles.fact, styles.onPhone)}>
                    Repository <span {...stylex.props(styles.value)}>{repoName(repo.url)}</span>
                  </div>
                )}
                {environment && (
                  <div {...stylex.props(styles.fact, styles.onPhone)}>
                    Environment <span {...stylex.props(styles.value)}>{environment}</span>
                  </div>
                )}
                <div {...stylex.props(styles.fact)}>
                  Cost <span {...stylex.props(styles.value)}>${usage.cost.total.toFixed(2)}</span>
                </div>
              </div>
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

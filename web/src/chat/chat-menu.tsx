import { Menu } from '@base-ui/react/menu';
import type { Session } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Braces, Check, ChevronRight, CircleCheck, Ellipsis, Pencil, Plus, Trash2, Undo2 } from 'lucide-react';
import { Suspense, useState } from 'react';

import { api } from '../data/api.ts';
import { environmentsQuery } from '../data/queries.ts';
import { EnvironmentFormSlot, type FormState } from '../environments/form-loader.ts';
import { DeleteDialog, settle, unsettle } from '../sidebar/acts.ts';
import { isWorking } from '../sidebar/groups.ts';
import { color } from '../tokens.stylex.ts';
import { IconButton } from '../ui/button.tsx';
import { useIsPhone } from '../ui/phone.ts';
import { popup } from '../ui/popup.ts';

const styles = stylex.create({
  chosen: { marginInlineStart: 'auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  open: { backgroundColor: { ':is([data-popup-open])': color.active } },
});

type EnvironmentProps = {
  session: Session;
  onEnvironment: (name: string | null) => void;
  /** Asks for the form of an environment, or of a new one with null. */
  onForm: (name: string | null) => void;
};

/** Which secrets the chat's commands get, and the way to change them. */
function EnvironmentMenu({ session, onEnvironment, onForm }: EnvironmentProps) {
  const { environment } = session;
  const isPhone = useIsPhone();
  const { data: environments } = useQuery(environmentsQuery);
  const names = (environments ?? []).map(({ name }) => name);
  const options = [{ value: '', label: 'No environment' }, ...names.map((name) => ({ value: name, label: name }))];

  return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger {...stylex.props(popup.item, styles.open)}>
        <span {...stylex.props(popup.icon)}>
          <Braces size={15} aria-hidden />
        </span>
        Environment
        <span {...stylex.props(popup.hint, styles.chosen)}>{environment ?? 'None'}</span>
        <span {...stylex.props(popup.icon)}>
          <ChevronRight size={14} aria-hidden />
        </span>
      </Menu.SubmenuTrigger>
      <Menu.Portal>
        <Menu.Positioner
          side={isPhone ? 'bottom' : 'left'}
          align={isPhone ? 'end' : 'start'}
          sideOffset={isPhone ? 4 : 6}
          alignOffset={isPhone ? 0 : -5}
          collisionPadding={10}
          {...stylex.props(popup.place)}
        >
          <Menu.Popup {...stylex.props(popup.box, popup.narrow)}>
            <div {...stylex.props(popup.list)}>
              <Menu.RadioGroup
                value={environment ?? ''}
                onValueChange={(picked) => onEnvironment(String(picked) || null)}
              >
                {options.map(({ value, label }) => (
                  <Menu.RadioItem key={value} value={value} closeOnClick {...stylex.props(popup.item)}>
                    <span {...stylex.props(popup.text)}>{label}</span>
                    <Menu.RadioItemIndicator {...stylex.props(popup.icon)}>
                      <Check size={15} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
              <Menu.Separator {...stylex.props(popup.line)} />
              {environment && names.includes(environment) && (
                <Menu.Item onClick={() => onForm(environment)} {...stylex.props(popup.item)}>
                  <span {...stylex.props(popup.icon)}>
                    <Pencil size={14} aria-hidden />
                  </span>
                  <span {...stylex.props(popup.text)}>Edit {environment}</span>
                </Menu.Item>
              )}
              <Menu.Item onClick={() => onForm(null)} {...stylex.props(popup.item)}>
                <span {...stylex.props(popup.icon)}>
                  <Plus size={15} aria-hidden />
                </span>
                New environment
              </Menu.Item>
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  );
}

type Props = { session: Session; isOpenFirst: boolean };

/** What can be done with a chat, and what its commands get. */
export default function ChatMenu({ session, isOpenFirst }: Props) {
  const { id, settledAt } = session;
  const isSettled = settledAt !== null;
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate } = useMutation({ mutationFn: isSettled ? unsettle : settle });
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- as above.
  const { mutate: choose } = useMutation({
    mutationFn: (environment: string | null) => api('PATCH', `/sessions/${id}`, { environment }),
  });
  const [dialog, setDialog] = useState<'never' | 'open' | 'closed'>('never');
  const [form, setForm] = useState<FormState>();

  return (
    <>
      <Menu.Root modal={false} defaultOpen={isOpenFirst}>
        <Menu.Trigger render={<IconButton label="More" />}>
          <Ellipsis size={17} aria-hidden />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="end" sideOffset={6} collisionPadding={10} {...stylex.props(popup.place)}>
            <Menu.Popup {...stylex.props(popup.box, popup.medium)}>
              <div {...stylex.props(popup.list)}>
                <EnvironmentMenu
                  session={session}
                  onEnvironment={choose}
                  onForm={(name) => setForm({ name, isOpen: true })}
                />
                {!isWorking(session) && (
                  <>
                    <Menu.Item onClick={() => mutate(id)} {...stylex.props(popup.item)}>
                      <span {...stylex.props(popup.icon)}>
                        {isSettled ? <Undo2 size={15} aria-hidden /> : <CircleCheck size={15} aria-hidden />}
                      </span>
                      {isSettled ? 'Reopen' : 'Settle'}
                    </Menu.Item>
                    <Menu.Item onClick={() => setDialog('open')} {...stylex.props(popup.item, popup.danger)}>
                      <span {...stylex.props(popup.icon, popup.danger)}>
                        <Trash2 size={15} aria-hidden />
                      </span>
                      Delete
                    </Menu.Item>
                  </>
                )}
              </div>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {dialog !== 'never' && (
        <Suspense>
          <DeleteDialog id={id} title={session.title} isOpen={dialog === 'open'} onClose={() => setDialog('closed')} />
        </Suspense>
      )}
      {form && (
        <Suspense>
          <EnvironmentFormSlot form={form} onClose={() => setForm({ ...form, isOpen: false })} onSaved={choose} />
        </Suspense>
      )}
    </>
  );
}

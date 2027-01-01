import type { Session, Snapshot } from '@cloud-swe/protocol';
import * as stylex from '@stylexjs/stylex';
import { useMutation, useQuery } from '@tanstack/react-query';
import { BookMarked, Box } from 'lucide-react';
import type { ReactNode } from 'react';

import { type ModelRef, nearestEffort } from '../composer/choices.ts';
import { Composer } from '../composer/composer.tsx';
import { EffortPicker, ModelPicker } from '../composer/model-pickers.tsx';
import { type Outgoing, sendDraft, stopRun } from '../composer/send.ts';
import { api } from '../data/api.ts';
import { modelsQuery } from '../data/queries.ts';
import { isWorking } from '../sidebar/groups.ts';
import { color } from '../tokens.stylex.ts';
import { useIsPhone } from '../ui/phone.ts';
import { baseOf } from './changes-query.ts';
import { repoName } from './names.ts';
import { isBusy, queuedIn } from './pending.ts';
import { Queued } from './queued.tsx';

const styles = stylex.create({
  place: {
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
    height: 22,
    paddingInline: 8,
    color: color.inkMuted,
    fontSize: 12,
    fontWeight: 500,
  },
  end: { marginInlineStart: 'auto' },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

function Place({ icon, children, style }: { icon: ReactNode; children: string; style?: stylex.StyleXStyles }) {
  return (
    <span {...stylex.props(styles.place, style)}>
      {icon}
      <span {...stylex.props(styles.name)}>{children}</span>
    </span>
  );
}

/** Where the chat works, which is settled once it has begun. */
function Places({ session }: { session: Session }) {
  const repo = baseOf(session);

  return (
    <>
      {repo && <Place icon={<BookMarked size={13} aria-hidden />}>{repoName(repo.url)}</Place>}
      {session.environment && (
        <Place icon={<Box size={13} aria-hidden />} style={styles.end}>
          {session.environment}
        </Place>
      )}
    </>
  );
}

function ModelPickers({ session: { id, model } }: { session: Session }) {
  const { data: providers } = useQuery(modelsQuery);
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate } = useMutation({ mutationFn: (next: object) => api('PATCH', `/sessions/${id}`, { model: next }) });
  const effortsOf = (ref: ModelRef) =>
    providers?.find(({ provider }) => provider === ref.provider)?.models.find((one) => one.id === ref.id)?.efforts;

  return (
    <>
      <ModelPicker
        value={model}
        onPick={(picked) => {
          const efforts = effortsOf(picked);
          mutate({ ...picked, ...(efforts && { effort: nearestEffort(model.effort, efforts) }) });
        }}
      />
      <EffortPicker
        value={model.effort}
        efforts={effortsOf(model) ?? [model.effort]}
        onPick={(effort) => mutate({ provider: model.provider, id: model.id, effort })}
      />
    </>
  );
}

/** Where the next message is written, above it those that wait for their turn. */
export function ChatBox({ snapshot, outgoing }: { snapshot: Snapshot; outgoing: readonly Outgoing[] }) {
  const { session } = snapshot;
  const { id, run, activeConversationId: conversation } = session;
  const isPhone = useIsPhone();
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate: stop } = useMutation({ mutationFn: stopRun });
  const queued = queuedIn(snapshot, outgoing);
  const runId = isWorking(session) && run.kind !== 'idle' && run.kind !== 'cancelling' ? run.runId : undefined;
  const hasPlace = !isPhone && (baseOf(session) !== undefined || session.environment !== null);

  const onSend = (isLater: boolean) => {
    const mode = isLater ? 'followUp' : 'steer';
    void sendDraft(id, conversation, isBusy(session) ? mode : 'start');
  };

  return (
    <div>
      {queued.length > 0 && <Queued session={session} messages={queued} />}
      <Composer
        chat={id}
        placeholder="Reply"
        isLow
        isFocused
        onSend={onSend}
        onStop={runId ? () => stop({ chat: id, conversation, runId }) : undefined}
        tools={<ModelPickers session={session} />}
        strip={hasPlace ? <Places session={session} /> : undefined}
      />
    </div>
  );
}

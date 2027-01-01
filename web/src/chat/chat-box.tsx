import type { Session, Snapshot } from '@cloud-swe/protocol';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Suspense } from 'react';

import { type ModelRef, nearestEffort } from '../composer/choices.ts';
import { Composer } from '../composer/composer.tsx';
import { EffortPicker, ModelPicker } from '../composer/model-pickers.tsx';
import { type Outgoing, sendDraft, stopRun } from '../composer/send.ts';
import { api } from '../data/api.ts';
import { modelsQuery } from '../data/queries.ts';
import { isWorking } from '../sidebar/groups.ts';
import { part } from '../ui/part.ts';
import { loadContextMeter } from './parts.ts';
import { isBusy, queuedIn } from './pending.ts';
import { Queued } from './queued.tsx';

const ContextMeter = part(loadContextMeter);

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
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation -- the live socket brings the change.
  const { mutate: stop, isPending: isStopping } = useMutation({ mutationFn: stopRun });
  const queued = queuedIn(snapshot, outgoing);
  const runId = isWorking(session) && run.kind !== 'idle' && run.kind !== 'cancelling' ? run.runId : undefined;

  const onSend = (isLater: boolean) => {
    const mode = isLater ? 'followUp' : 'steer';
    sendDraft({ chat: id, conversation }, isBusy(session) ? mode : 'start');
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
        onStop={runId ? () => !isStopping && stop({ chat: id, conversation, runId }) : undefined}
        tools={
          <>
            <Suspense>
              <ContextMeter session={session} />
            </Suspense>
            <ModelPickers session={session} />
          </>
        }
      />
    </div>
  );
}

// The messages that were sent and that the agent hasn't read yet.

import type { Session, Snapshot } from '@cloud-swe/protocol';
import type { Attachment } from '@cloud-swe/protocol/attachments';

/** With an address of its own while the chat doesn't have it yet. */
export type File = Attachment & { picture?: string | undefined };

/** A message of the person's on its way to the server. */
export type Outgoing = {
  operationId: string;
  mode: 'start' | 'steer' | 'followUp';
  text: string;
  files: readonly File[];
  /** The server hasn't answered for a while. */
  isLate: boolean;
};
type Pending = Session['pending'][number];

/** Whether the agent is at work on the chat's last turn right now. */
export const isBusy = ({ run, compacting }: Pick<Session, 'run' | 'compacting'>) =>
  compacting || run.kind === 'running' || run.kind === 'retrying' || run.kind === 'cancelling';

export const isQueued = ({ mode, status, from }: Pending) =>
  mode === 'followUp' && status === 'queued' && from.kind === 'person';

/** The messages of the person's that the agent has read, by the ID they were sent with. */
export const readIn = ({ history }: Snapshot) =>
  new Set(history.entries.flatMap((entry) => (entry.kind === 'message' && entry.sent ? [entry.sent.operationId] : [])));

/** Every message that the chat has, read or not. */
export const heldIn = (snapshot: Snapshot): ReadonlySet<string> =>
  new Set([...readIn(snapshot), ...snapshot.session.pending.map(({ operationId }) => operationId)]);

/** `runId` is missing while the message is on its way. */
export type Queued = Pick<Outgoing, 'operationId' | 'text' | 'files' | 'isLate'> & { runId: string | undefined };

/** What the person wrote for after the work that goes on now. */
export function queuedIn(snapshot: Snapshot, outgoing: readonly Outgoing[]): Queued[] {
  const held = heldIn(snapshot);

  return [
    ...snapshot.session.pending.filter(isQueued).map(({ operationId, runId, text, attachments }) => ({
      operationId,
      runId,
      text,
      files: attachments,
      isLate: false,
    })),
    ...outgoing
      .filter(({ operationId, mode }) => mode === 'followUp' && !held.has(operationId))
      .map(({ operationId, text, files, isLate }) => ({ operationId, runId: undefined, text, files, isLate })),
  ];
}

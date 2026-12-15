/**
 * Path: server/src/sessions/sent.ts
 * Used by: server/src/sessions/transcript.ts.
 * Purpose: How each message the person sent reached the agent: the operation ID its entry names, and whether Pi took it into a run that was already going, read from where Pi placed it.
 */

import type { SentMessage } from '@cloud-swe/protocol';
import { NativeUserMessage } from '@cloud-swe/protocol/native';
import type { EntryRecord } from '@earendil-works/pi-durable';

import { USER_MESSAGE_KIND } from './attachments.ts';

/** The operation ID of the person's request a record's message came from. Undefined for any other record. */
function sentBy(record: EntryRecord): SentMessage['operationId'] | undefined {
  if (record.kind !== USER_MESSAGE_KIND) return undefined;
  const data = NativeUserMessage.safeParse(record.data);

  return data.success ? data.data.operationId : undefined;
}

type Step = 'answer' | 'tools';

/** A model step a record ends: the model's message, or a tool round's result. Undefined for inputs and notes. */
function step(record: EntryRecord): Step | undefined {
  const role = record.model?.length === 1 ? record.model[0]?.role : undefined;

  if (role === 'assistant') return 'answer';

  return role === 'toolResult' ? 'tools' : undefined;
}

/**
 * How each message the person sent among `records` reached the agent, by entry ID.
 *
 * The entry's kind and data are fixed when the request is admitted, before Pi decides where the message goes, so
 * `steered` is read from where Pi placed it. Pi places a queued input in one of two ways. A running generation places
 * it at its next boundary, and its commit stamps the entry with that generation's task (`byTaskId`): after a tool
 * round the run goes on with it (steered), while after the model's final answer the run ends and the input starts the
 * next one. An input Pi took while the conversation was idle is placed by the request's own commit, which stamps no
 * task: it started a run of its own. So a message is steered only when a run placed it and the last model step before
 * it, skipping other inputs and notes placed with it, is a tool round's result. Queue modes are not consulted:
 * a `followUp` is only placed at a final answer, and a `steer` to an idle chat by the request's commit.
 *
 * `earlier` reads the records before an entry, newest first, for a message whose step before it is not among
 * `records`: the first entry of a history page, or one kept just after a compaction's cut.
 */
export async function sentMessages(
  records: readonly EntryRecord[],
  earlier: (before: number) => Promise<readonly EntryRecord[]>,
): Promise<ReadonlyMap<number, SentMessage>> {
  const marks = new Map<number, SentMessage>();
  let last: Step | undefined;

  // In ID order: a head marker comes first in Pi's view but was written after the entries it keeps.
  for (const record of [...records].sort((a, b) => Number(a.id) - Number(b.id))) {
    const operationId = sentBy(record);

    if (operationId !== undefined) {
      if (record.byTaskId !== undefined && last === undefined)
        last = (await earlier(Number(record.id))).map(step).find((found) => found !== undefined);

      marks.set(Number(record.id), { operationId, steered: record.byTaskId !== undefined && last === 'tools' });
    }

    last = step(record) ?? last;
  }

  return marks;
}

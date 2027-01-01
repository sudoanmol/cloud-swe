import type { CancelRunResponse, Session, ThinkingEffort } from '@cloud-swe/protocol';
import { useSyncExternalStore } from 'react';

import { api, ApiError } from '../data/api.ts';
import type { ConversationId, SessionId } from '../data/ids.ts';
import { showError } from '../ui/toast.ts';
import { type Attached, type Draft, EMPTY, giveBack, givenBack, letGo, NEW, takeDraft, writeDraft } from './draft.ts';
import { checkKept, forget } from './uploads.ts';

/** What a chat starts with, apart from its first message. */
export type Setting = {
  repo?: { url: string; branch?: string };
  environment?: string;
  model?: { provider: string; id: string; effort: ThinkingEffort };
};

type Mode = 'steer' | 'followUp';

/** A message on its way to the server, which shows as if it were there. */
export type Outgoing = Draft & { operationId: string; mode: Mode };

const outbox = new Map<string, readonly Outgoing[]>();
const listeners = new Set<() => void>();
const NONE: readonly Outgoing[] = [];

function subscribe(changed: () => void) {
  listeners.add(changed);

  return () => listeners.delete(changed);
}

function putOut(chat: string, messages: readonly Outgoing[]) {
  outbox.set(chat, messages);
  for (const changed of listeners) changed();
}

const outgoingOf = (chat: string) => outbox.get(chat) ?? NONE;

export const useOutgoing = (chat: string) => useSyncExternalStore(subscribe, () => outgoingOf(chat));

/** Forgets the messages that the chat itself has by now. */
export function arrived(chat: string, operationIds: ReadonlySet<string>) {
  const { here = [], rest = [] } = Object.groupBy(outgoingOf(chat), ({ operationId }) =>
    operationIds.has(operationId) ? 'here' : 'rest',
  );
  if (here.length === 0) return;
  putOut(chat, rest);
  for (const { files } of here) for (const { picture } of files) forget(picture);
}

// The same request keeps its ID when it is sent again, so that one whose answer was lost isn't done twice.
const lost = new Map<string, string>();

function operationFor(request: string, underWay: readonly Outgoing[] = NONE) {
  const held = lost.get(request);
  // The same words said twice in a row are two messages.
  const isHeld = held !== undefined && !underWay.some(({ operationId }) => operationId === held);
  const operationId = isHeld ? held : crypto.randomUUID();
  lost.set(request, operationId);

  return operationId;
}

const ATTEMPTS = 3;
const PAUSE_MS = 800;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks again when no answer came. Only for a request that the server knows by its ID. */
async function surely<T>(ask: () => Promise<T>, attempt = 1): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof ApiError || attempt >= ATTEMPTS) throw error;
    await pause(PAUSE_MS * attempt);

    return surely(ask, attempt + 1);
  }
}

/** What a server that lost a file said about the message it was in: each is looked for again. */
const unsure = (files: readonly Attached[]) =>
  files.map((file) => (file.sentIn ? file : { ...file, upload: { kind: 'busy' } as const }));

async function send(chat: string, conversation: string, draft: Draft, mode: Mode) {
  const { text, files } = draft;
  const attachments = files.map(({ id }) => id);
  const request = JSON.stringify([chat, conversation, text, attachments]);
  const operationId = operationFor(request, outgoingOf(chat));
  putOut(chat, [...outgoingOf(chat), { ...draft, operationId, mode }]);

  try {
    await surely(() =>
      api('POST', `/sessions/${chat}/conversations/${conversation}/messages`, {
        operationId,
        mode,
        text,
        ...(attachments.length > 0 && { attachments }),
      }),
    );
    lost.delete(request);
    letGo(chat);
  } catch (error) {
    if (error instanceof ApiError) lost.delete(request);
    putOut(
      chat,
      outgoingOf(chat).filter((message) => message.operationId !== operationId),
    );
    const isFileGone = error instanceof ApiError && error.code === 'attachment_not_found';
    giveBack(chat, isFileGone ? { text, files: unsure(files) } : draft);
    if (isFileGone) checkKept(chat);
    showError(error);
  }
}

/** How a message reaches a chat: while its agent works, after that work, and else right away. */
export const modeFor = ({ kind }: Session['run']): Mode =>
  kind === 'running' || kind === 'cancelling' || kind === 'retrying' ? 'followUp' : 'steer';

/** Sends what a chat's draft holds. It shows at once, and comes back into the draft if the server doesn't take it. */
export const sendDraft = (chat: string, conversation: string, mode: Mode) =>
  send(chat, conversation, takeDraft(chat), mode);

/** Sends something that is no draft, such as a word to go on. */
export const sendText = (chat: string, conversation: string, text: string, mode: Mode) =>
  send(chat, conversation, { text, files: [] }, mode);

export const canSend = ({ text, files }: Draft) =>
  (text.trim() !== '' || files.length > 0) && files.every(({ upload }) => upload.kind === 'ready');

/** Makes a chat from the draft of a new one, and sends it there. Returns where, as soon as the chat is there. */
export async function startChat(draft: Draft, setting: Setting) {
  const request = JSON.stringify([draft.text, draft.files.map(({ id }) => id), setting]);
  const operationId = operationFor(request);
  const { session } = await surely(() => api<{ session: Session }>('POST', '/sessions', { operationId, ...setting }));
  lost.delete(request);
  // The chat has it from here on, also when sending it fails.
  writeDraft(session.id, draft);
  writeDraft(NEW, EMPTY);
  void sendDraft(session.id, session.activeConversationId, 'steer');

  return session.id;
}

type Run = { chat: SessionId; conversation: ConversationId; runId: string };

async function cancel({ chat, conversation, runId }: Run) {
  const operationId = crypto.randomUUID();
  const { restoredMessages } = await surely(() =>
    api<CancelRunResponse>('POST', `/sessions/${chat}/conversations/${conversation}/cancel`, { operationId, runId }),
  );

  return {
    text: restoredMessages
      .map(({ text }) => text)
      .filter(Boolean)
      .join('\n\n'),
    files: restoredMessages.flatMap(({ attachments }) => attachments.map((file) => givenBack(chat, file))),
  };
}

/** Stops a run, or withdraws a message that waits for its turn. What was waiting comes back into the draft. */
export async function stopRun(run: Run) {
  const back = await cancel(run);
  if (back.text !== '' || back.files.length > 0) giveBack(run.chat, back);
}

/** Lets a message that waits for its turn into the work that goes on. */
export async function sendNow(run: Run) {
  const back = await cancel(run);
  // It may have had its turn meanwhile.
  if (back.text !== '' || back.files.length > 0) await send(run.chat, run.conversation, back, 'steer');
}

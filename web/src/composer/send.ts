import type { CancelRunResponse, OperationReceipt, Session, ThinkingEffort } from '@cloud-swe/protocol';
import { useSyncExternalStore } from 'react';
import type { z } from 'zod';

import { api, ApiError } from '../data/api.ts';
import type { ConversationId, SessionId } from '../data/ids.ts';
import { listeners } from '../data/listeners.ts';
import { untilAnswered } from '../data/until-answered.ts';
import { showError } from '../ui/toast.ts';
import {
  type Attached,
  type Draft,
  EMPTY,
  giveBack,
  givenBack,
  NEW,
  readDraft,
  ready,
  toKeep,
  writeDraft,
} from './draft.ts';
import { type Cancel, forgetErrand, keepErrand, keptErrands, type Message, type Mode } from './errands.ts';
import { checkKept, forget } from './uploads.ts';

/** What a chat starts with, apart from its first message. */
export type Setting = {
  repo?: { url: string; branch?: string };
  environment?: string;
  model?: { provider: string; id: string; effort: ThinkingEffort };
};

/** A message on its way to the server, which shows as if it were there. */
export type Outgoing = Draft & {
  operationId: string;
  mode: Mode;
  /** The server hasn't answered for a while. It is asked until it does. */
  isLate: boolean;
  /** When the server took it. The chat has it from then on, and says so a moment later. */
  acceptedAt?: string;
};

const outbox = new Map<string, readonly Outgoing[]>();
const { tell, subscribe } = listeners();
const NONE: readonly Outgoing[] = [];

function putOut(chat: string, messages: readonly Outgoing[]) {
  outbox.set(chat, messages);
  tell();
}

const outgoingOf = (chat: string) => outbox.get(chat) ?? NONE;

export const useOutgoing = (chat: string) => useSyncExternalStore(subscribe, () => outgoingOf(chat));

/**
 * Forgets the messages that the chat itself has by now: those it shows, and any that the server took before the newest
 * thing in it (`updatedAt`), which then stands further up than what this page holds of the chat.
 */
export function arrived(chat: string, shown: ReadonlySet<string>, updatedAt: string) {
  const { here = [], rest = [] } = Object.groupBy(outgoingOf(chat), ({ operationId, acceptedAt }) =>
    shown.has(operationId) || (acceptedAt !== undefined && Date.parse(acceptedAt) < Date.parse(updatedAt))
      ? 'here'
      : 'rest',
  );
  if (here.length === 0) return;
  putOut(chat, rest);

  for (const { operationId, files } of here) {
    forgetErrand(operationId);
    for (const { picture } of files) forget(picture);
  }
}

/** How long the server may take for one answer. */
const ANSWER_MS = 60_000;
const post = <T>(path: string, body: object) => api<T>('POST', path, body, AbortSignal.timeout(ANSWER_MS));

const placeOf = ({ chat, conversation }: Message | Cancel) => `/sessions/${chat}/conversations/${conversation}`;

/** What a server that lost a file said about the message it was in: each is looked for again. */
const unsure = (files: readonly Attached[]) =>
  files.map((file) => (file.sentIn ? file : { ...file, upload: { kind: 'busy' } as const }));

function setLate(chat: string, isLate: boolean) {
  const messages = outgoingOf(chat);
  if (messages.some((message) => message.isLate !== isLate))
    putOut(
      chat,
      messages.map((message) => ({ ...message, isLate })),
    );
}

/** Sends a message until the server answers. Only its no brings the message back into the draft. */
async function deliver(message: Message) {
  const { chat, operationId, mode, text, files } = message;

  try {
    const { acceptedAt } = await untilAnswered(
      () =>
        post<z.infer<typeof OperationReceipt>>(`${placeOf(message)}/messages`, {
          operationId,
          mode: mode === 'start' ? 'steer' : mode,
          text,
          ...(files.length > 0 && { attachments: files.map(({ id }) => id) }),
        }),
      { onLate: () => setLate(chat, true) },
    );
    putOut(
      chat,
      outgoingOf(chat).map((held) => (held.operationId === operationId ? { ...held, acceptedAt } : held)),
    );
  } catch (error) {
    const refused = outgoingOf(chat).find((held) => held.operationId === operationId);
    // The chat had it already, from an attempt whose answer was lost.
    if (!refused) return;
    putOut(
      chat,
      outgoingOf(chat).filter((held) => held !== refused),
    );
    const isFileGone = error instanceof ApiError && error.code === 'attachment_not_found';
    giveBack(chat, isFileGone ? { text, files: unsure(refused.files) } : refused);
    if (isFileGone) checkKept(chat);
    showError(error);
  } finally {
    forgetErrand(operationId);
    setLate(chat, false);
  }
}

const lines = new Map<string, Promise<void>>();

/** Shows a message in its chat and sends it after those before it, or they could arrive in another order. */
function send(message: Message, files: readonly Attached[]) {
  const { chat, operationId, mode, text } = message;
  keepErrand(message);
  const before = outgoingOf(chat);
  putOut(chat, [...before, { operationId, mode, text, files, isLate: before.some(({ isLate }) => isLate) }]);
  lines.set(
    chat,
    (lines.get(chat) ?? Promise.resolve()).then(() => deliver(message)),
  );
}

type Place = { chat: string; conversation: string };

function sendNew(
  { chat, conversation }: Place,
  { text, files }: Draft,
  mode: Mode,
  operationId: string = crypto.randomUUID(),
) {
  send({ kind: 'message', operationId, chat, conversation, at: Date.now(), mode, text, files: toKeep(files) }, files);
}

/** Sends what a chat's draft holds. It shows at once, and comes back into the draft if the server refuses it. */
export function sendDraft(place: Place, mode: Mode) {
  sendNew(place, readDraft(place.chat), mode);
  writeDraft(place.chat, EMPTY);
}

/** Sends something that is no draft, such as a word to go on. */
export const sendText = (place: Place, text: string, mode: Mode) => sendNew(place, { text, files: [] }, mode);

export const canSend = ({ text, files }: Draft) =>
  (text.trim() !== '' || files.length > 0) && files.every(({ upload }) => upload.kind === 'ready');

/** About as long as somebody watches a chat start. */
const MOST_STARTS = 3;
/** A start without an answer. The same one again has the same ID, so that it makes no second chat. */
let started: { request: string; operationId: string } | undefined;

/** What was written and attached after a draft was sent. All of the text when the sent part of it was changed too. */
const sinceSent = (sent: Draft, now: Draft): Draft => ({
  text: now.text.startsWith(sent.text) ? now.text.slice(sent.text.length).trimStart() : now.text,
  files: now.files.filter(({ id }) => !sent.files.some((file) => file.id === id)),
});

/** Makes a chat from the draft of a new one, and sends it there. Returns where, as soon as the chat is there. */
export async function startChat(draft: Draft, setting: Setting) {
  const request = JSON.stringify(setting);
  if (started?.request !== request) started = { request, operationId: crypto.randomUUID() };
  const { operationId } = started;
  const { session } = await untilAnswered(() => post<{ session: Session }>('/sessions', { operationId, ...setting }), {
    most: MOST_STARTS,
  });
  started = undefined;
  sendNew({ chat: session.id, conversation: session.activeConversationId }, draft, 'start');
  writeDraft(session.id, sinceSent(draft, readDraft(NEW)));
  writeDraft(NEW, EMPTY);

  return session.id;
}

/** Asks for a run to be stopped until the server answers, which is when what was waiting comes back. */
async function cancel(errand: Cancel) {
  const { operationId, chat, conversation, runId, steerAs } = errand;
  keepErrand(errand);

  try {
    const { restoredMessages } = await untilAnswered(() =>
      post<CancelRunResponse>(`${placeOf(errand)}/cancel`, { operationId, runId }),
    );
    const back = {
      text: restoredMessages
        .map(({ text }) => text)
        .filter(Boolean)
        .join('\n\n'),
      files: restoredMessages.flatMap(({ attachments }) => attachments.map((file) => givenBack(chat, file))),
    };
    // It may have had its turn meanwhile.
    if (back.text === '' && back.files.length === 0) return;
    if (steerAs) sendNew({ chat, conversation }, back, 'steer', steerAs);
    else giveBack(chat, back);
  } finally {
    forgetErrand(operationId);
  }
}

type Run = { chat: SessionId; conversation: ConversationId; runId: string };
const canceling = (run: Run) => ({ kind: 'cancel', operationId: crypto.randomUUID(), at: Date.now(), ...run }) as const;

/** Stops a run, or withdraws a message that waits for its turn. What was waiting comes back into the draft. */
export const stopRun = (run: Run) => cancel(canceling(run));

/** Lets a message that waits for its turn into the work that goes on. */
export const sendNow = (run: Run) => cancel({ ...canceling(run), steerAs: crypto.randomUUID() });

// Goes on with what an earlier visit left.
for (const errand of keptErrands()) {
  if (errand.kind === 'message') send(errand, errand.files.map(ready));
  else cancel(errand).catch(showError);
}

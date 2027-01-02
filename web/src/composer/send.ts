import type { CancelRunResponse, OperationReceipt, Session, ThinkingEffort } from '@cloud-swe/protocol';
import { useSyncExternalStore } from 'react';
import type { z } from 'zod';

import { api, ApiError, isRefusal } from '../data/api.ts';
import type { ConversationId, SessionId } from '../data/ids.ts';
import { listeners } from '../data/listeners.ts';
import { askAgain, untilAnswered } from '../data/until-answered.ts';
import { showError } from '../ui/toast.ts';
import {
  type Attached,
  type Draft,
  EMPTY,
  giveBack,
  givenBack,
  isBlank,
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
/** About twelve seconds of them. Had it done the work at one, the next would have been answered with that. */
const MOST_FAULTS = 5;
const post = <T>(path: string, body: object) => api<T>('POST', path, body, AbortSignal.timeout(ANSWER_MS));

const placeOf = ({ chat, conversation }: Message | Cancel) => `/sessions/${chat}/conversations/${conversation}`;

/** What a server that lost a file said about the message it was in: each is looked for again. */
const unsure = (files: readonly Attached[]) =>
  files.map((file) => (file.sentIn ? file : { ...file, upload: { kind: 'busy' } as const }));

/** What the server hasn't answered for a while, and the chat that each is in. All that is sent there waits with it. */
const late = new Map<string, string>();
const isLateIn = (chat: string) => [...late.values()].includes(chat);

function showLate(chat: string) {
  const isLate = isLateIn(chat);
  const messages = outgoingOf(chat);
  if (messages.some((message) => message.isLate !== isLate))
    putOut(
      chat,
      messages.map((message) => ({ ...message, isLate })),
    );
}

/** Asks for something in a chat until the server answers, and shows when that takes long. */
async function answerTo<T>({ operationId, chat }: Message | Cancel, ask: () => Promise<T>) {
  const onLate = () => {
    late.set(operationId, chat);
    showLate(chat);
  };

  try {
    return await untilAnswered(ask, { mostFaults: MOST_FAULTS, onLate });
  } finally {
    late.delete(operationId);
    showLate(chat);
  }
}

/** Sends a message until the server answers. It comes back into the draft if that is a no, or if the server can't do it. */
async function deliver(message: Message) {
  const { chat, operationId, mode, text, files } = message;

  try {
    const { acceptedAt } = await answerTo(message, () =>
      post<z.infer<typeof OperationReceipt>>(`${placeOf(message)}/messages`, {
        operationId,
        mode: mode === 'start' ? 'steer' : mode,
        text,
        ...(files.length > 0 && { attachments: files.map(({ id }) => id) }),
      }),
    );
    forgetErrand(operationId);
    putOut(
      chat,
      outgoingOf(chat).map((held) => (held.operationId === operationId ? { ...held, acceptedAt } : held)),
    );
  } catch (error) {
    // First, or a full browser has no room for the draft.
    forgetErrand(operationId);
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
  }
}

/** Shows a message in its chat, and keeps it until the server has it. */
function show(message: Message, files: readonly Attached[]) {
  const { chat, operationId, mode, text } = message;
  keepErrand(message);
  putOut(chat, [...outgoingOf(chat), { operationId, mode, text, files, isLate: isLateIn(chat) }]);
}

/** What was asked last in each chat. A message goes after that, or it could arrive before it. */
const lines = new Map<string, Promise<unknown>>();

function send(message: Message, files: readonly Attached[]) {
  show(message, files);
  lines.set(
    message.chat,
    (lines.get(message.chat) ?? Promise.resolve()).then(() => deliver(message)),
  );
}

type Place = { chat: string; conversation: string };

const messageOf = ({ chat, conversation }: Place, { text, files }: Draft, mode: Mode): Message => ({
  kind: 'message',
  operationId: crypto.randomUUID(),
  chat,
  conversation,
  at: Date.now(),
  mode,
  text,
  files: toKeep(files),
});

/** Sends what a chat's draft holds. It shows at once, and comes back into the draft if the server refuses it. */
export function sendDraft(place: Place, mode: Mode) {
  const draft = readDraft(place.chat);
  // First, or a full browser has no room for the message.
  writeDraft(place.chat, EMPTY);
  send(messageOf(place, draft, mode), draft.files);
}

/** Sends something that is no draft, such as a word to go on. */
export const sendText = (place: Place, text: string, mode: Mode) =>
  send(messageOf(place, { text, files: [] }, mode), []);

export const canSend = (draft: Draft) => !isBlank(draft) && draft.files.every(({ upload }) => upload.kind === 'ready');

/** About as long as somebody watches a chat start. */
const MOST_STARTS = 3;
/** A start without an answer. The same one again has the same ID, so that it makes no second chat. */
let started: { request: string; operationId: string } | undefined;

/** Whether nobody has done anything with a chat: it gets a title from its first message. */
const isUnused = ({ id, title }: Session) => title === null && outgoingOf(id).length === 0 && isBlank(readDraft(id));

/** Makes a chat, or finds the one that an earlier press made, whose answer was lost. */
async function makeChat(setting: Setting): Promise<Session> {
  const request = JSON.stringify(setting);
  const isAgain = started?.request === request;
  const operationId = (isAgain && started?.operationId) || crypto.randomUUID();
  started = { request, operationId };

  try {
    const { session } = await untilAnswered(
      () => post<{ session: Session }>('/sessions', { operationId, ...setting }),
      { most: MOST_STARTS },
    );
    started = undefined;
    if (!isAgain || isUnused(session)) return session;
  } catch (error) {
    if (!isRefusal(error)) throw error;
    started = undefined;
    if (!isAgain) throw error;
  }

  // That chat was found in the list meanwhile, and used or deleted.
  return makeChat(setting);
}

/** What was written and attached after a draft was sent. All of the text when the sent part of it was changed too. */
const sinceSent = (sent: Draft, now: Draft): Draft => ({
  text: now.text.startsWith(sent.text) ? now.text.slice(sent.text.length).trimStart() : now.text,
  files: now.files.filter(({ id }) => !sent.files.some((file) => file.id === id)),
});

/** Makes a chat from the draft of a new one, and sends it there. Returns where, as soon as the chat is there. */
export async function startChat(draft: Draft, setting: Setting) {
  const { id: chat, activeConversationId: conversation } = await makeChat(setting);
  const since = sinceSent(draft, readDraft(NEW));
  writeDraft(NEW, EMPTY);
  writeDraft(chat, since);
  send(messageOf({ chat, conversation }, draft, 'start'), draft.files);

  return chat;
}

/** The stops without an answer, by the run. */
const stops = new Map<string, { errand: Cancel; asked: Promise<void> }>();

/** Asks for a run to be stopped until the server answers, which is when it says what was waiting. */
async function withdraw(errand: Cancel): Promise<Draft> {
  const { operationId, chat, runId } = errand;
  keepErrand(errand);

  try {
    const { restoredMessages } = await answerTo(errand, () =>
      post<CancelRunResponse>(`${placeOf(errand)}/cancel`, { operationId, runId }),
    );
    forgetErrand(operationId);

    return {
      text: restoredMessages
        .map(({ text }) => text)
        .filter(Boolean)
        .join('\n\n'),
      files: restoredMessages.flatMap(({ attachments }) => attachments.map((file) => givenBack(chat, file))),
    };
  } catch (error) {
    // After anything else the server may have withdrawn what waited, and only the same request again brings it back.
    if (isRefusal(error)) forgetErrand(operationId);
    throw error;
  } finally {
    stops.delete(runId);
  }
}

async function cancel(errand: Cancel) {
  const back = await withdraw(errand);
  // It may have had its turn meanwhile.
  if (isBlank(back)) return;
  // Only now: the last press decides.
  const { chat, conversation, steerAs } = errand;
  if (!steerAs) return giveBack(chat, back);
  const message = { ...messageOf({ chat, conversation }, back, 'steer'), operationId: steerAs };
  show(message, back.files);
  // Before what was sent after it.
  await deliver(message);
}

/** Stops at once, whatever else is on its way. What is sent after it waits for it, or it would be refused. */
function stop(errand: Cancel) {
  const { chat, runId } = errand;
  const asked = cancel(errand);
  stops.set(runId, { errand, asked });
  lines.set(chat, Promise.allSettled([lines.get(chat), asked]));

  return asked;
}

type Run = { chat: SessionId; conversation: ConversationId; runId: string };

async function stopOnce(run: Run, steerAs?: string) {
  const pending = stops.get(run.runId);

  if (pending) {
    pending.errand.steerAs = steerAs;
    keepErrand(pending.errand);
    askAgain();
    // The press that it came from says what goes wrong.
    await Promise.allSettled([pending.asked]);

    return;
  }

  const unanswered = keptErrands().find((errand) => errand.kind === 'cancel' && errand.runId === run.runId);
  const operationId = unanswered?.operationId ?? crypto.randomUUID();
  await stop({ kind: 'cancel', operationId, at: Date.now(), ...run, steerAs });
}

/** Stops a run, or withdraws a message that waits for its turn. What was waiting comes back into the draft. */
export const stopRun = (run: Run) => stopOnce(run);

/** Lets a message that waits for its turn into the work that goes on. */
export const sendNow = (run: Run) => stopOnce(run, crypto.randomUUID());

// Goes on with what an earlier visit left.
for (const errand of keptErrands()) {
  if (errand.kind === 'message') send(errand, errand.files.map(ready));
  else stop(errand).catch(showError);
}

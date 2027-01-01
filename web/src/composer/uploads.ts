import type { Attachment, ATTACHMENT_LIMITS, ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { z } from 'zod';

import { api, ApiError } from '../data/api.ts';
import { sendFile } from '../data/send-file.ts';
import { stayWhile } from '../updates.ts';
import { type Attached, pictureOf, readDraft, writeDraft, writeFile } from './draft.ts';
import { asShown, isPhoto, plainName } from './file.ts';

// Uploads start as soon as a file is attached and go on whatever page is shown, so they live outside React.

type Limits = typeof ATTACHMENT_LIMITS;

const FILE_BYTES: Limits['fileBytes'] = 52_428_800;
const MOST_FILES: Limits['perMessage'] = 20;
const SHOWN: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] satisfies readonly z.infer<
  typeof ImageMediaType
>[];

const AT_ONCE = 3;
/** How long the server may take to say whether it has a file. */
const LOOK_MS = 15_000;
const RETRY_FIRST_MS = 1000;
/** About half a minute of attempts, in which a restarted server is back. */
const MOST_ATTEMPTS = 6;

/** Trying again can't help. */
class Final extends Error {}
/** The server doesn't have it. Another tab may still be uploading it, so it is looked for again when this one is shown. */
class Missing extends Final {}

type Job = {
  chat: string;
  /** Has the file on the server, or finds it there. */
  attempt: (signal: AbortSignal) => Promise<Attachment>;
  /** Only this page has the file. */
  isOnlyHere: boolean;
  attempts: number;
  /** The attempt under way. */
  running?: AbortController;
  /** The wait for the next one. */
  timer?: ReturnType<typeof setTimeout>;
  /** Given up, until somebody asks again or the network is back. */
  isOver?: boolean;
};

/** One for each file that isn't ready and still can be, oldest first. */
const jobs = new Map<string, Job>();
stayWhile(() => [...jobs.values()].some(({ isOnlyHere }) => isOnlyHere));

const mayPass = (error: unknown) =>
  !(error instanceof Final) &&
  !(error instanceof ApiError && error.status < 500 && ![401, 408, 429].includes(error.status));

/** Lets go of the picture that this page made of a file of its own. */
export function forget(picture: string | undefined) {
  if (picture?.startsWith('blob:')) URL.revokeObjectURL(picture);
}

function startWaiting() {
  const free = AT_ONCE - [...jobs.values()].filter(({ running }) => running).length;
  const waiting = [...jobs].filter(([, job]) => !job.running && !job.timer && !job.isOver);
  for (const [id, job] of waiting.slice(0, free)) void run(id, job);
}

async function run(id: string, job: Job) {
  const { chat } = job;
  const running = new AbortController();
  job.running = running;
  job.attempts += 1;

  try {
    const stored = await job.attempt(running.signal);
    if (jobs.get(id) !== job) return;
    jobs.delete(id);
    const shown = readDraft(chat).files.find((file) => file.id === id)?.picture;
    const picture = pictureOf(stored);
    if (!picture) forget(shown);
    writeFile(chat, id, { ...stored, picture: picture && (shown ?? picture), upload: { kind: 'ready' } });
  } catch (error) {
    if (jobs.get(id) !== job) return;
    job.running = undefined;
    const canRetry = mayPass(error);

    if (canRetry && job.attempts < MOST_ATTEMPTS) {
      const longest = RETRY_FIRST_MS * 2 ** (job.attempts - 1);
      // Spread out, so several files don't all come back at once.
      job.timer = setTimeout(() => again(job), longest * (0.5 + Math.random() / 2));
      writeFile(chat, id, { upload: { kind: 'busy' } });
    } else {
      if (canRetry || error instanceof Missing) job.isOver = true;
      else jobs.delete(id);
      const message = error instanceof Error ? error.message : 'It couldn’t be uploaded.';
      writeFile(chat, id, { upload: { kind: 'failed', message, canRetry } });
    }
  } finally {
    startWaiting();
  }
}

function again(job: Job) {
  clearTimeout(job.timer);
  job.timer = undefined;
  job.isOver = false;
  startWaiting();
}

/** Starts a job anew, with all its attempts. */
function restart(id: string, job: Job) {
  if (job.running) return;
  job.attempts = 0;
  writeFile(job.chat, id, { upload: { kind: 'busy' } });
  again(job);
}

export function retry(id: string) {
  const job = jobs.get(id);
  if (job) restart(id, job);
}

/** A phone stops a page's uploads when it is put away, and the wait for the next attempt may be long. */
function wake() {
  if (document.visibilityState !== 'visible') return;
  for (const [id, job] of jobs) if (job.timer !== undefined || job.isOver) restart(id, job);
}

window.addEventListener('online', wake);
document.addEventListener('visibilitychange', wake);

function start(id: string, { chat, attempt, isOnlyHere }: Pick<Job, 'chat' | 'attempt' | 'isOnlyHere'>) {
  jobs.set(id, { chat, attempt, isOnlyHere, attempts: 0 });
  startWaiting();
}

/** Asks for the files of a draft that an earlier visit left: the server drops those that wait for a week. */
export function checkKept(chat: string) {
  for (const { id, upload } of readDraft(chat).files) {
    if (upload.kind !== 'busy' || jobs.has(id)) continue;

    start(id, { chat, attempt: (signal) => look(id, signal), isOnlyHere: false });
  }
}

async function look(id: string, signal: AbortSignal): Promise<Attachment> {
  const path = `/attachments/${encodeURIComponent(id)}`;

  try {
    const until = AbortSignal.any([signal, AbortSignal.timeout(LOOK_MS)]);
    const stored = await api<Attachment>('GET', path, undefined, until);
    if (stored.id === id) return stored;
  } catch (error) {
    const isGone = error instanceof ApiError && error.status === 404;
    throw isGone ? new Missing('It isn’t on the server. Attach it again.') : error;
  }

  throw new Error('The server didn’t answer as it should.');
}

/** Puts files into a draft and uploads them. Returns what is wrong with those it didn't take. */
export function attach(chat: string, files: readonly File[]): string[] {
  const empty = files.filter(({ size }) => size === 0);
  const large = files.filter(({ size }) => size > FILE_BYTES);
  const good = files.filter(({ size }) => size > 0 && size <= FILE_BYTES);
  const taken = good.slice(0, Math.max(0, MOST_FILES - readDraft(chat).files.length));

  const added = taken.map((file) => {
    const kind = SHOWN.includes(file.type) ? 'image' : 'file';

    return {
      file,
      item: {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a UUID is one.
        id: crypto.randomUUID() as Attachment['id'],
        kind,
        name: plainName(file.name),
        mediaType: file.type || 'application/octet-stream',
        bytes: file.size,
        upload: { kind: 'busy' },
        // react-doctor-disable-next-line react-doctor/no-create-object-url-without-revoke -- `remove` does, or the end of the page: it holds no copy of the file.
        picture: kind === 'image' ? URL.createObjectURL(file) : undefined,
      } satisfies Attached,
    };
  });

  // Before anything is waited for, so they keep their order and their places.
  writeDraft(chat, { files: [...readDraft(chat).files, ...added.map(({ item }) => item)] });
  for (const { file, item } of added) start(item.id, { chat, attempt: upload(chat, item, file), isOnlyHere: true });

  const names = (some: readonly File[]) => some.map(({ name }) => name).join(', ');

  return [
    ...(taken.length < good.length ? [`A message takes ${MOST_FILES} files at most.`] : []),
    ...(large.length > 0 ? [`Over 50 MB: ${names(large)}`] : []),
    ...(empty.length > 0 ? [`Nothing in it: ${names(empty)}`] : []),
  ];
}

function upload(chat: string, { id, name }: Attached, file: File): Job['attempt'] {
  let sent: { name: string; body: Blob } | undefined;

  return async (signal) => {
    if (!sent && isPhoto(file)) {
      const body = await asShown(file);
      // Once, or a retry could send other bytes under the same ID.
      sent = body ? { name: plainName(`${name.replace(/\.[^.]*$/, '')}.jpg`), body } : { name, body: file };
    }

    sent ??= { name, body: file };
    signal.throwIfAborted();
    writeFile(chat, id, { upload: { kind: 'busy', percent: 0 } });

    try {
      return await sendFile(id, sent.body, {
        name: sent.name,
        signal,
        onPercent: (percent) => writeFile(chat, id, { upload: { kind: 'busy', percent } }),
      });
    } catch (error) {
      // A browser reads the file as it sends it, and doesn't say when that is what failed.
      if (!(error instanceof ApiError))
        await sent.body
          .slice(0, 1)
          .arrayBuffer()
          .catch(() => {
            throw new Final('The file was changed or moved. Attach it again.');
          });
      throw error;
    }
  };
}

/** Takes a file out of a draft, and off the server. */
export function remove(chat: string, { id, picture, sentIn }: Attached) {
  const job = jobs.get(id);
  jobs.delete(id);
  clearTimeout(job?.timer);
  job?.running?.abort();
  writeDraft(chat, { files: readDraft(chat).files.filter((file) => file.id !== id) });
  forget(picture);
  startWaiting();
  // The chat keeps what was sent in it.
  if (sentIn) return;
  // If this fails, the server drops the file by itself in a week.
  api('DELETE', `/attachments/${encodeURIComponent(id)}`).catch(() => undefined);
}

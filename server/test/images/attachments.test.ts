import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { type Entry, HistoryResponse, type Snapshot } from '@cloud-swe/protocol';
import { Attachment } from '@cloud-swe/protocol/attachments';
import { z } from 'zod';

import { attachedLines } from '../../src/harness/attached.ts';
import { holdModel } from '../support/held-rig.ts';
import { download, jpeg, realPng, upload, webp } from '../support/images.ts';
import { lifecycleRig, type Rig } from '../support/lifecycle-rig.ts';
import { refusal, storedText, userMessage } from '../support/rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';

const SentImage = z.object({
  type: z.literal('image'),
  source: z.strictObject({ type: z.literal('base64'), media_type: z.string(), data: z.string() }),
});

// A captured Anthropic request's messages; the one with images holds the text, then the images.
const ModelRequest = z.object({ messages: z.array(z.object({ content: z.unknown() })) });

const ImageMessage = z.tuple([z.object({ type: z.literal('text'), text: z.string() })], SentImage);

/** Each message of a model request that carries images: its text, then its images. */
const imageMessages = (body: string) =>
  ModelRequest.parse(JSON.parse(body)).messages.flatMap(({ content }) => {
    const parsed = ImageMessage.safeParse(content);

    return parsed.success && parsed.data.length > 1 ? [parsed.data] : [];
  });

type File = { bytes: Buffer<ArrayBuffer>; name: string; type: string };

/** Attaches files, as a person does before they send the message. */
const attach = (rig: Rig, files: readonly File[]) =>
  Promise.all(
    files.map(async ({ bytes, name, type }) => {
      const response = await upload(rig.base(), crypto.randomUUID(), bytes, { name, type });
      assert.equal(response.status, 201, name);

      return Attachment.parse(await response.json());
    }),
  );

const idsOf = (attachments: readonly Attachment[]) => attachments.map(({ id }) => id);
const text = (name: string, words: string): File => ({ bytes: Buffer.from(words), name, type: 'text/plain' });
/** Where the agent is told a file is. */
const pathOf = (attachment: Attachment) => /saved at (\S+)\]$/.exec(attachedLines([attachment]))?.[1] ?? '';
/** What the model was sent in its newest request, as text. */
const asked = (rig: Rig) => JSON.stringify(JSON.parse(rig.bodies.at(-1) ?? ''));

const userOf = (entries: readonly Entry[]) => {
  const user = entries.find((entry) => entry.kind === 'message' && entry.role === 'user');

  return user?.kind === 'message' ? user.content : undefined;
};

test('a message with files reaches the model with its pictures and where the files are, every client sees them, and nothing else holds them', async () => {
  await using rig = await lifecycleRig();
  const session = await rig.create();

  const files: File[] = [
    { bytes: realPng(80, 60), name: 'shot.png', type: 'image/png' },
    { bytes: await jpeg(300, 200), name: 'photo.jpg', type: 'image/jpeg' },
    { bytes: realPng(64, 64), name: 'data.bin', type: 'application/x-thing' },
    { bytes: await webp(200, 200), name: 'last.webp', type: 'image/webp' },
  ];

  // No picture, whatever it is called.
  files[2]?.bytes.write('nope');
  const pictures = files.filter(({ type }) => type.startsWith('image/'));
  // A slice of each file's bytes, raw and as base64: no stored row may hold either, no response the base64.
  const raw = files.map(({ bytes }) => bytes.subarray(600, 664).toString('latin1'));
  const encoded = files.map(({ bytes }) => bytes.toString('base64').slice(800, 864));
  const stream = await rig.events(session.id);
  const attachments = await attach(rig, files);

  const unknown = await rig.submit(session.id, { text: 'look', attachments: [crypto.randomUUID()] });
  assert.deepEqual(await refusal(unknown), { status: 404, code: 'attachment_not_found' });

  const words = 'What is in these?';
  const message = { operationId: crypto.randomUUID(), text: words, attachments: idsOf(attachments) };
  const receipt = await rig.accepted(await rig.submit(session.id, message));
  // Its answer was lost, and the app sends it again, though its uploads are the chat's by now.
  assert.deepEqual(await rig.accepted(await rig.submit(session.id, message)), receipt);
  await rig.settled(session.id);

  const sentImages = pictures.map(({ type, bytes }) => ({
    type: 'image',
    source: { type: 'base64', media_type: type, data: bytes.toString('base64') },
  }));

  const [first] = imageMessages(rig.bodies[0] ?? '');
  assert.ok(first, 'one message of the model request carries the images');
  assert.equal(first[0].text, `${words}\n\n${attachedLines(attachments)}`);
  assert.deepEqual(first.slice(1), sentImages);

  const blocks = [
    { kind: 'text', text: words },
    ...attachments.map((attachment) => ({ kind: 'attachment', attachment })),
  ];
  const streamed = await stream.until(
    (snapshot: Snapshot) => userOf(snapshot.history.entries)?.length === blocks.length,
  );
  assert.deepEqual(userOf(streamed.history.entries), blocks);
  const snapshot = await rig.snapshot(session.id);
  const historyText = await (await rig.api(rig.conversation(session.id) + '/history?limit=100')).text();
  const { entries } = HistoryResponse.parse(JSON.parse(historyText));
  assert.deepEqual(userOf(entries), blocks);

  for (const [index, { id }] of attachments.entries()) {
    const response = await download(rig.base(), session.id, id, true);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(files[index]?.bytes ?? Buffer.alloc(0)));
  }

  // Going back to just after the message keeps the same files.
  const answer = entries.find((entry) => entry.kind === 'message' && entry.role === 'assistant');
  assert.ok(answer);
  const fork = (await rig.rewind(session.id, answer.id)).conversationId;
  assert.deepEqual(userOf((await rig.snapshot(session.id, fork)).history.entries), blocks);

  // Every later request, after a restart too, carries the same images, so the prompt cache keeps matching.
  stream.close();
  await rig.restart();
  const last = attachments.slice(3);
  await rig.accepted(await rig.submit(session.id, { text: 'And this one again?', attachments: idsOf(last) }, fork));
  await rig.settled(session.id);
  const [kept, repeated] = imageMessages(rig.bodies.at(-1) ?? '');
  assert.deepEqual(kept?.slice(1), sentImages);
  assert.deepEqual(repeated?.slice(1), sentImages.slice(2));

  const responses = [
    JSON.stringify(snapshot),
    historyText,
    await (await rig.api(`/v1/sessions/${session.id}`)).text(),
    await (await rig.api('/v1/sessions')).text(),
    JSON.stringify(stream.received.map(({ event }) => event)),
  ];

  const stored = await storedText(rig.dataDir);
  // The scan finds what the databases do hold, so its misses below mean something.
  assert.ok(stored.includes('And this one again?'), 'the scan finds the stored message');

  for (const marker of [...encoded, ...raw])
    for (const held of [stored, ...responses])
      assert.equal(held.includes(marker), false, 'no row or answer holds bytes');
});

test('a message of files alone is named after them, and a stop gives its files back to send again', async () => {
  await using rig = await lifecycleRig();
  const { call } = holdModel(rig);
  const { id } = await rig.create();
  const [notes, shot] = await attach(rig, [
    text('meeting notes.txt', 'Ship it'),
    { bytes: realPng(9, 9), name: 'shot.png', type: 'image/png' },
  ]);
  assert.ok(notes && shot);

  await rig.accepted(await rig.submit(id, { text: '', attachments: [notes.id] }));
  const first = await call(0);
  assert.match(first.body, /meeting-notes\.txt\]/);
  assert.match((await rig.session(id)).title ?? '', /meeting notes\.txt/);
  const found = await (await rig.api('/v1/sessions/search?query=meeting%20notes')).text();
  assert.ok(found.includes(id), 'search finds it by the name of its file');

  const message = { text: '', mode: 'followUp', attachments: [shot.id] };
  const queued = await rig.accepted(await rig.submit(id, message));
  const waiting = (await rig.session(id)).pending.find(({ operationId }) => operationId === queued.operationId);
  assert.deepEqual(waiting?.attachments, [shot]);

  const { restoredMessages } = await rig.cancelled(await rig.cancel(id, queued.runId));
  assert.deepEqual(restoredMessages, [
    { operationId: queued.operationId, mode: 'followUp', text: '', attachments: [shot] },
  ]);
  first.finish();
  await rig.settled(id);

  await rig.accepted(await rig.submit(id, { text: 'This one', attachments: [shot.id] }));
  const second = await call(1);
  assert.equal(imageMessages(second.body).length, 1);
  second.finish();
  await rig.settled(id);
  assert.deepEqual(userOf((await rig.history(id)).entries), [{ kind: 'attachment', attachment: notes }]);
});

test('the agent finds the files where it is told, also in a sandbox made anew, and its own changes to them stay', async () => {
  await using rig = await lifecycleRig();
  const { id, workspace } = await rig.create();
  const bytes = Buffer.from(Array.from({ length: 3_000_000 }, (_, at) => at % 251));
  const [notes, data] = await attach(rig, [
    text("Año 'one' $(x).txt", 'first words'),
    { bytes, name: 'data.bin', type: 'application/octet-stream' },
  ]);
  assert.ok(notes && data);
  const show = `cat ${pathOf(notes)}; sha256sum < ${pathOf(data)}`;
  const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const placed = () => rig.requests('POST', /\/bytes$|\/file$/).filter(({ search }) => search.includes('uploads'));

  await rig.accepted(await rig.submit(id, { text: 'Read them later', attachments: idsOf([notes, data]) }));
  await rig.settled(id);
  const listed = await sandboxRun(workspace.id, 'ls ~/.cloud-swe/uploads');
  assert.notEqual(listed.code, 0, 'nothing is written before the agent uses its sandbox');

  await rig.run(id, 'Now', rig.bash(show));
  assert.match(rig.lastOutput(), /first words/);
  assert.ok(rig.lastOutput().includes(hash));

  // It slept, and may have gone back to an older save: what is there stays as it is, and what is gone comes back.
  assert.equal((await sandboxRun(workspace.id, `printf changed > ${pathOf(notes)}; rm ${pathOf(data)}`)).code, 0);
  assert.equal((await rig.sandbox(workspace.id, '/stop', '{}')).status, 200);
  await rig.run(id, 'Again', rig.bash(show));
  assert.match(rig.lastOutput(), /changed/);
  assert.ok(rig.lastOutput().includes(hash));
  const before = placed().length;
  await rig.run(id, 'Once more', rig.bash(show));
  assert.equal(placed().length, before, 'what is there is not written again');

  await rig.expire(workspace.id);
  await rig.run(id, 'In a new one', rig.bash(show));
  assert.notEqual((await rig.session(id)).workspace.id, workspace.id);
  assert.match(rig.lastOutput(), /first words/);
  assert.ok(rig.lastOutput().includes(hash));
});

test('a file that cannot be put into the sandbox fails no tool call, the agent is told, and the next call brings it', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const files = await attach(rig, [text('notes.txt', 'here now'), text('other.txt', 'here now')]);
  // The server looks at them in the order of their IDs, so the one it lost comes before the one that fails.
  const [gone, notes] = files.toSorted((one, other) => (one.id < other.id ? -1 : 1));
  assert.ok(gone && notes);
  let fails = true;
  rig.setIntercept(({ method, path, search, body }) =>
    fails && method !== 'GET' && /\/(file|bytes)$/.test(path) && (search + body).includes('uploads')
      ? new Response('full', { status: 507 })
      : undefined,
  );

  await rig.accepted(await rig.submit(id, { text: 'Keep this', attachments: [gone.id, notes.id] }));
  await rig.settled(id);
  await rm(join(rig.dataDir, 'attachments', id, `${gone.id}.original`));
  await rig.run(id, 'Look', rig.bash(`echo works; cat ${pathOf(notes)}`));
  assert.match(rig.lastOutput(), /works/);
  assert.doesNotMatch(rig.lastOutput(), /here now/);
  const told = asked(rig).replaceAll('\\"', "'");
  assert.ok(told.includes(`could not be put into the sandbox: '${notes.name}'`));
  assert.ok(told.includes(`has lost this attached file: '${gone.name}'`));

  fails = false;
  await rig.run(id, 'Look again', rig.bash(`cat ${pathOf(notes)}`));
  assert.match(rig.lastOutput(), /here now/);
});

test('the file of a message that was taken back never reaches the sandbox', async () => {
  await using rig = await lifecycleRig();
  const { call } = holdModel(rig);
  const { id } = await rig.create();
  const [sent, taken] = await attach(rig, [text('sent.txt', 'sent'), text('taken-back.txt', 'taken back')]);
  assert.ok(sent && taken);
  const { runId } = await rig.accepted(await rig.submit(id, { text: 'One', attachments: [sent.id] }));
  const first = await call(0);
  await rig.accepted(await rig.submit(id, { text: 'Two', mode: 'followUp', attachments: [taken.id] }));
  await rig.cancelled(await rig.cancel(id, runId));
  first.finish();
  await rig.settled(id);
  rig.setAnswer(undefined);

  await rig.run(id, 'Look', rig.bash('ls -R ~/.cloud-swe/uploads'));
  assert.match(rig.lastOutput(), /sent\.txt/);
  assert.doesNotMatch(rig.lastOutput(), /taken-back/);
});

test('the file of a message that the person went back to before never reaches the sandbox', async () => {
  await using rig = await lifecycleRig();
  const { id } = await rig.create();
  const [cut, sent] = await attach(rig, [text('cut.txt', 'cut'), text('sent.txt', 'sent')]);
  assert.ok(cut && sent);
  await rig.accepted(await rig.submit(id, { text: 'One', attachments: [cut.id] }));
  await rig.settled(id);
  const { conversationId } = await rig.rewind(id, userMessage((await rig.history(id)).entries, 'One').id);
  await rig.accepted(await rig.submit(id, { text: 'Two', attachments: [sent.id] }, conversationId));
  await rig.settled(id);

  await rig.run(id, 'Look', rig.bash('ls -R ~/.cloud-swe/uploads'), conversationId);
  assert.match(rig.lastOutput(), /sent\.txt/);
  assert.doesNotMatch(rig.lastOutput(), /cut\.txt/);
});

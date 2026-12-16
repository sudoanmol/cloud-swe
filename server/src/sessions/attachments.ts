/**
 * Path: server/src/sessions/attachments.ts
 * Used by: server/src/sessions/{file-deletes,messages,models,routes,sent,thread,tool-images,transcript}.ts.
 * Purpose: A session's image attachments: two files each in R2 (the model copy and the optional original), small rows in the Thread that name them, a message's or a tool's images as placeholders, and the swap of placeholders for the model copies' public bucket addresses, or a note when the model would refuse one, in each model request.
 */

import { Buffer } from 'node:buffer';

import type { ContentBlock } from '@cloud-swe/protocol';
import { Attachment, type ImageMediaType } from '@cloud-swe/protocol/attachments';
import { NativeUserMessage } from '@cloud-swe/protocol/native';
import {
  StoredAttachment,
  StoredFileDeletes,
  type StoredImageFile,
  StoredUploads,
  UNSENT_UPLOAD_LIMIT,
} from '@cloud-swe/protocol/storage';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { EntryRecord, InputEntry } from '@earendil-works/pi-durable';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { apiError, failure, respond, type Result, success } from '../errors.ts';
import { type KvReader, type KvWriter, readParsed } from '../storage.ts';
import { requireSession } from '../thread-store.ts';

// The Thread's outbox of attachment files owed an R2 delete; file-deletes.ts retries it.
export const OUTBOX = 'pending-file-deletes';

export const owedKeys = async (storage: KvReader) => (await readParsed(storage, OUTBOX, StoredFileDeletes))?.keys ?? [];

/** Adds files to the outbox, in the transaction that drops the row naming them. */
async function oweDeletes(tx: KvReader & KvWriter, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const owed = await owedKeys(tx);

  await tx.put(OUTBOX, StoredFileDeletes.parse({ keys: [...new Set([...owed, ...keys])] }));
}

// Not `pi.*`: an application kind. A message the person sent is placed as it, with data naming the request that sent it
// and each image's attachment; so is a message of the server's that has images, which it never sends.
export const USER_MESSAGE_KIND = 'cloud-swe.user';

// What Pi's image content holds for an uploaded attachment instead of base64. `:` is not a base64 character, so no
// base64 image can look like one.
const PLACEHOLDER = 'attachment:';

// What it holds for a tool's image: the base64 of `cloud-swe-attachment:<id>`, since code mode decodes each image a
// script shows. No image's base64 starts like it: every image type starts with its own signature. The marker is 21
// bytes, so its base64 is a fixed 28-character prefix.
const TOOL_MARKER = 'cloud-swe-attachment:';

const TOOL_PREFIX = Buffer.from(TOOL_MARKER).toString('base64');

/** The attachment ID an image's data names, either way, or undefined for base64 bytes. */
export function attachmentOf(data: string): string | undefined {
  if (data.startsWith(PLACEHOLDER)) return data.slice(PLACEHOLDER.length);

  if (data.startsWith(TOOL_PREFIX)) return Buffer.from(data, 'base64').toString('latin1').slice(TOOL_MARKER.length);

  return undefined;
}

export type AttachmentFile = 'model' | 'original';

type MediaType = z.output<typeof ImageMediaType>;

export type AttachmentHost = {
  env: Pick<Env, 'ATTACHMENTS' | 'ATTACHMENTS_PUBLIC_URL'>;
  storage: DurableObjectStorage;
};

const attachmentKey = (id: string) => `attachment:${id}`;

const waitingIds = async (storage: KvReader) => (await readParsed(storage, 'uploads', StoredUploads))?.ids ?? [];

const keysOf = (attachment: StoredAttachment | undefined) =>
  [attachment?.model?.key, attachment?.original?.key].filter((key) => key !== undefined);

/** Stores the unsent uploads, oldest first, and removes those past the bound; returns their files, now owed a delete. */
async function keepUnsent(tx: DurableObjectTransaction, waiting: string[]): Promise<string[]> {
  const evicted = waiting.splice(0, Math.max(0, waiting.length - UNSENT_UPLOAD_LIMIT));

  const files = await Promise.all(
    evicted.map(async (old) => keysOf(await readParsed(tx, attachmentKey(old), StoredAttachment))),
  );

  await tx.put('uploads', StoredUploads.parse({ ids: waiting }));
  await tx.delete(evicted.map(attachmentKey));
  await oweDeletes(tx, files.flat());

  return files.flat();
}

type Size = { width: number; height: number } | undefined;

const sized = (width: number, height: number): Size => (width > 0 && height > 0 ? { width, height } : undefined);

const asciiAt = (bytes: Uint8Array, offset: number, text: string) =>
  Buffer.from(bytes.subarray(offset, offset + text.length)).toString('latin1') === text;

function webpSize(bytes: Uint8Array, view: DataView): Size {
  if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) return undefined;

  if (asciiAt(bytes, 12, 'VP8 ')) return sized(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);

  if (asciiAt(bytes, 12, 'VP8L')) {
    const bits = view.getUint32(21, true);

    return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }

  if (!asciiAt(bytes, 12, 'VP8X')) return undefined;

  return sized((view.getUint32(24, true) & 0xff_ff_ff) + 1, (view.getUint32(27, true) & 0xff_ff_ff) + 1);
}

function jpegSize(view: DataView): Size {
  if (view.getUint16(0) !== 0xff_d8) return undefined;

  for (let offset = 2; offset + 9 <= view.byteLength;) {
    const marker = view.getUint8(offset + 1);

    if (view.getUint8(offset) !== 0xff) return undefined;

    if (marker === 0xff) {
      offset++;
      continue;
    }

    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return sized(view.getUint16(offset + 7), view.getUint16(offset + 5));
    }

    offset += 2 + view.getUint16(offset + 2);
  }

  return undefined;
}

/**
 * The width and height an image's header declares, read without decoding it, or undefined when the bytes are not an
 * image of `mediaType`: PNG's IHDR, GIF's screen, WebP's VP8, VP8L or VP8X chunk, JPEG's first SOF segment.
 */
export function imageSize(bytes: Uint8Array, mediaType: MediaType): Size {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  try {
    switch (mediaType) {
      case 'image/png':
        return view.getUint32(0) === 0x89_50_4e_47 && asciiAt(bytes, 12, 'IHDR')
          ? sized(view.getUint32(16), view.getUint32(20))
          : undefined;
      case 'image/gif':
        return asciiAt(bytes, 0, 'GIF8') ? sized(view.getUint16(6, true), view.getUint16(8, true)) : undefined;
      case 'image/webp':
        return webpSize(bytes, view);
      case 'image/jpeg':
        return jpegSize(view);
    }
  } catch {
    // A header cut short reads past the end.
    return undefined;
  }
}

/**
 * Writes one file of an attachment to R2 under a key of its own, then hands what was stored to `record`. When either
 * fails, the file is deleted again.
 */
async function putFile<T>(
  env: Pick<Env, 'ATTACHMENTS'>,
  { sessionId, attachmentId }: { sessionId: string; attachmentId: string },
  file: AttachmentFile,
  mediaType: MediaType,
  body: ReadableStream | ArrayBuffer | Uint8Array,
  record: (stored: StoredImageFile) => Promise<T>,
): Promise<T> {
  const key = `${sessionId}/${attachmentId}/${file}/${crypto.randomUUID()}`;
  const object = await env.ATTACHMENTS.put(key, body, { httpMetadata: { contentType: mediaType } });

  try {
    // R2 includes the MD5 of every object that is not a multipart upload.
    const md5 = object?.checksums.md5;

    if (!object || !md5) throw new Error('R2 stored a file without its MD5');

    return await record({ key, mediaType, bytes: object.size, md5: Buffer.from(md5).toString('hex') });
  } catch (error) {
    await env.ATTACHMENTS.delete(key);
    throw error;
  }
}

/**
 * Stores one file of an upload the route has checked, then its row in the Thread, which keeps the first file stored
 * under the ID and deletes this one if it lost to it.
 */
export function storeFile(
  env: Pick<Env, 'ATTACHMENTS'>,
  thread: { recordUpload(id: string, file: AttachmentFile, stored: StoredImageFile): Promise<Response> },
  ids: { sessionId: string; attachmentId: string },
  file: AttachmentFile,
  mediaType: MediaType,
  body: ReadableStream | ArrayBuffer,
): Promise<Response> {
  return putFile(env, ids, file, mediaType, body, (stored) => thread.recordUpload(ids.attachmentId, file, stored));
}

/**
 * What Anthropic refuses, from its vision docs (2026-11-30): an image over 10 MB of base64, or over 8,000 px a side,
 * and once a request holds more than 20 images, one over 3,000 px a side (the bound its docs give for every platform).
 * Each request sends every image of the conversation again, so a long one always reaches the stricter bound.
 */
const MODEL_LIMITS = { base64Bytes: 10_000_000, side: 3000 } as const;

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Why the model would refuse this image, as the note it gets in its place, or null when it takes it. */
export function withheldNote(bytes: Uint8Array, mediaType: MediaType): string | null {
  const kind = mediaType.slice('image/'.length).toUpperCase();

  if (Math.ceil(bytes.length / 3) * 4 > MODEL_LIMITS.base64Bytes) {
    return `This ${kind} image is ${megabytes(bytes.length)}, over the model's image limit of ${megabytes((MODEL_LIMITS.base64Bytes / 4) * 3)}, so it was not sent.`;
  }

  const size = imageSize(bytes, mediaType);

  if (!size) return `This file is not a readable ${kind} image, so it was not sent.`;

  if (size.width > MODEL_LIMITS.side || size.height > MODEL_LIMITS.side) {
    return `This ${kind} image is ${size.width}x${size.height} px, over the model's limit of ${MODEL_LIMITS.side} px a side, so it was not sent.`;
  }

  return null;
}

/**
 * Stores an image a tool returned as an attachment of its own: the bytes in R2 as its model copy, and a row marked
 * sent, so the unsent-upload bound never evicts it. Returns the data that stands in for its base64.
 */
export async function storeToolImage(host: AttachmentHost, bytes: Uint8Array, mediaType: MediaType): Promise<string> {
  const { id: sessionId } = await requireSession(host.storage);
  const attachmentId = crypto.randomUUID();

  await putFile(host.env, { sessionId, attachmentId }, 'model', mediaType, bytes, (model) =>
    host.storage.put(
      attachmentKey(attachmentId),
      StoredAttachment.parse({ model, sent: true, withheld: withheldNote(bytes, mediaType) }),
    ),
  );

  return Buffer.from(TOOL_MARKER + attachmentId).toString('base64');
}

/**
 * Records a file just stored in R2, or answers a retry: the same type and bytes under the ID are the same upload
 * (200), others a conflict, and either way the new copy is deleted. A new attachment past UNSENT_UPLOAD_LIMIT removes
 * the oldest unsent one with its files, so an abandoned draft never blocks a new upload. Files to delete go into the
 * outbox with the row change, and `settleDeletes` deletes them from R2, retrying until R2 confirms.
 */
export async function recordUpload(
  host: AttachmentHost,
  settleDeletes: () => Promise<void>,
  id: string,
  file: AttachmentFile,
  stored: StoredImageFile,
): Promise<Response> {
  const { existing, removed } = await host.storage.transaction(async (tx) => {
    const saved = await readParsed(tx, attachmentKey(id), StoredAttachment);
    const kept = saved?.[file];

    if (kept) {
      await oweDeletes(tx, [stored.key]);

      return { existing: kept, removed: true };
    }

    const keys = saved ? [] : await keepUnsent(tx, [...(await waitingIds(tx)), id]);

    await tx.put(
      attachmentKey(id),
      StoredAttachment.parse({
        ...saved,
        sent: saved?.sent ?? false,
        withheld: saved?.withheld ?? null,
        [file]: stored,
      }),
    );

    return { existing: undefined, removed: keys.length > 0 };
  });

  if (removed) await settleDeletes();

  if (!existing)
    return respond(success(Attachment.parse({ id, mediaType: stored.mediaType, bytes: stored.bytes })), 201);

  if (existing.md5 !== stored.md5 || existing.mediaType !== stored.mediaType) return apiError('operation_conflict');

  return respond(success(Attachment.parse({ id, mediaType: existing.mediaType, bytes: existing.bytes })));
}

/** Where a file of the attachment is in R2. */
export async function storedFile(
  storage: KvReader,
  id: string,
  file: AttachmentFile,
): Promise<Result<StoredImageFile>> {
  const stored = (await readParsed(storage, attachmentKey(id), StoredAttachment))?.[file];

  return stored ? success(stored) : failure('attachment_not_found');
}

/** A file's bytes from R2, which never change under an ID. */
export async function serveFile(env: Pick<Env, 'ATTACHMENTS'>, found: Result<StoredImageFile>): Promise<Response> {
  if (!found.ok) return respond(found);
  const object = await env.ATTACHMENTS.get(found.value.key);

  if (!object) return apiError('attachment_not_found');

  return new Response(object.body, {
    headers: {
      'Content-Type': found.value.mediaType,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export type ModelImage = { url: string } | { note: string };

/**
 * What the model gets for an attachment: the model copy's address in the public bucket, or the note that stands in
 * for an image it would refuse. The address's random key is the only protection: anyone holding it can read the file,
 * so it is never stored, logged or returned by an API. Both are stable, so the prompt cache keeps matching.
 */
export async function modelImage(host: AttachmentHost, id: string): Promise<ModelImage> {
  const saved = await readParsed(host.storage, attachmentKey(id), StoredAttachment);
  const base = host.env.ATTACHMENTS_PUBLIC_URL?.replace(/\/$/, '');

  if (saved?.withheld) return { note: saved.withheld };

  if (!saved?.model || !base) throw new Error('An attachment the transcript names has no model URL');

  return { url: `${base}/${saved.model.key}` };
}

const Placeholder = z.looseObject({
  type: z.literal('image'),
  source: z.object({ type: z.literal('base64'), data: z.string().transform(attachmentOf).pipe(z.string()) }),
});

const RequestBlock = z.looseObject({ type: z.string() });

const ToolResultBlock = z.looseObject({ type: z.literal('tool_result'), content: z.array(RequestBlock) });

/** The part of an Anthropic Messages request that holds images. */
export const AnthropicPayload = z.looseObject({
  messages: z.array(z.looseObject({ content: z.union([z.string(), z.array(RequestBlock)]) })),
});

type AnthropicPayload = z.output<typeof AnthropicPayload>;

/**
 * The request with each attachment's image, in a message or a tool result, pointing at its model copy's URL instead
 * of a placeholder, or replaced by the note for one the model would refuse, keeping the block's other fields (its
 * cache marker). An image with real base64 stays as it is.
 */
export async function linkImages(
  payload: AnthropicPayload,
  modelImageOf: (id: string) => Promise<ModelImage>,
): Promise<AnthropicPayload> {
  const link = async (block: z.output<typeof RequestBlock>): Promise<z.output<typeof RequestBlock>> => {
    const result = ToolResultBlock.safeParse(block);

    if (result.success) return { ...result.data, content: await Promise.all(result.data.content.map(link)) };
    const image = Placeholder.safeParse(block);

    if (!image.success) return block;
    const { source: _source, ...rest } = image.data;
    const shown = await modelImageOf(image.data.source.data);

    return 'url' in shown
      ? { ...rest, source: { type: 'url', url: shown.url } }
      : { ...rest, type: 'text', text: shown.note };
  };

  const messages = await Promise.all(
    payload.messages.map(async (message) =>
      Array.isArray(message.content) ? { ...message, content: await Promise.all(message.content.map(link)) } : message,
    ),
  );

  return { ...payload, messages };
}

/**
 * What Pi gets for a message: its text, then a placeholder per image, placed as an entry that names the person's
 * request (`person`) and the images. Each named attachment is marked sent in the same transaction, so it is never
 * evicted: every later model request fetches it again. `marked` lists the ones this call marked, which the message's
 * intent keeps for `unmarkSent` if Pi refuses the message. Undefined when an attachment is not one of this session's or
 * has no model copy.
 */
export async function messageInput(
  host: { storage: DurableObjectStorage },
  request: { operationId: string; text: string; attachments?: readonly string[] | undefined },
  person: boolean,
): Promise<{ content: string | (TextContent | ImageContent)[]; entry?: InputEntry; marked: string[] } | undefined> {
  const { text, attachments = [] } = request;
  const operationId = person ? request.operationId : undefined;

  if (attachments.length === 0)
    return { content: text, entry: operationId === undefined ? undefined : userEntry(operationId, []), marked: [] };

  const images = await host.storage.transaction(async (tx) => {
    const found: { id: string; mediaType: MediaType; saved: StoredAttachment }[] = [];

    for (const id of attachments) {
      const saved = await readParsed(tx, attachmentKey(id), StoredAttachment);

      if (!saved?.model) return undefined;
      found.push({ id, mediaType: saved.model.mediaType, saved });
    }

    const waiting = await waitingIds(tx);

    await tx.put({
      ...Object.fromEntries(
        found.map(({ id, saved }) => [attachmentKey(id), StoredAttachment.parse({ ...saved, sent: true })]),
      ),
      uploads: StoredUploads.parse({ ids: waiting.filter((id) => !attachments.includes(id)) }),
    });

    return found;
  });

  if (!images) return undefined;

  return {
    content: [
      { type: 'text', text },
      ...images.map(({ id, mediaType }): ImageContent => ({
        type: 'image',
        data: PLACEHOLDER + id,
        mimeType: mediaType,
      })),
    ],
    entry: userEntry(
      operationId,
      images.map(({ id, mediaType }) => ({ id, mediaType })),
    ),
    marked: images.filter(({ saved }) => !saved.sent).map(({ id }) => id),
  };
}

/**
 * Undoes `messageInput`'s marks for a message Pi refused: the attachments it marked go back to the unsent uploads, as
 * the newest, so the bound can evict them again. No other message names them, since they were unsent until this one.
 * Uploads that arrived meanwhile may push the oldest past the bound, whose files go into the outbox.
 */
export async function unmarkSent(storage: DurableObjectStorage, marked: readonly string[]): Promise<void> {
  if (marked.length === 0) return;

  await storage.transaction(async (tx) => {
    const unsent: string[] = [];

    for (const id of marked) {
      const saved = await readParsed(tx, attachmentKey(id), StoredAttachment);

      if (saved?.sent) {
        await tx.put(attachmentKey(id), StoredAttachment.parse({ ...saved, sent: false }));
        unsent.push(id);
      }
    }

    await keepUnsent(tx, [...(await waitingIds(tx)).filter((id) => !unsent.includes(id)), ...unsent]);
  });
}

const userEntry = (
  operationId: string | undefined,
  attachments: z.input<typeof NativeUserMessage>['attachments'],
): InputEntry => ({
  kind: USER_MESSAGE_KIND,
  // Pi drops an undefined `operationId` when it copies the entry's data.
  data: NativeUserMessage.parse({ operationId, attachments }),
});

/** A user message's images as content blocks that name their attachments. */
export function imageBlocks(record: EntryRecord): ContentBlock[] {
  const named = record.kind === USER_MESSAGE_KIND ? NativeUserMessage.safeParse(record.data) : undefined;

  return named?.success
    ? named.data.attachments.map(({ id, mediaType }) => ({ kind: 'image', attachmentId: id, mediaType }))
    : [];
}

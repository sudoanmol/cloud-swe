/**
 * Path: server/src/sessions/image-refs.ts
 * Used by: server/src/sessions/{messages,models,sent,tool-images,transcript}.ts.
 * Purpose: How Pi's records name images without holding their bytes: a message or tool result carries an attachment's ID where the base64 would be, and each model request gets the bytes put back, in memory only.
 */

import { Buffer } from 'node:buffer';

import type { ContentBlock, SubmitMessageRequest } from '@cloud-swe/protocol';
import { NativeUserMessage } from '@cloud-swe/protocol/native';
import type { ImageContent, Message, TextContent } from '@earendil-works/pi-ai';
import type { EntryRecord, InputEntry } from '@earendil-works/pi-durable';
import type { z } from 'zod';

import type { Attachments, ModelImage } from '../attachments.ts';

// Not `pi.*`: an application kind. A message the person sent is placed as it, with data naming the request that sent it
// and each image's attachment.
export const USER_MESSAGE_KIND = 'cloud-swe.user';

// What Pi's image content holds instead of an image's bytes: this, then the attachment's ID in base64. It is base64
// itself, because code mode decodes every image a script shows. Its 12 bytes fill whole base64 groups, so they always
// encode the same, and no image format starts with them.
const PREFIX = Buffer.from('attachment: ').toString('base64');

/** The data that stands in for an attachment's bytes. */
export const imageRef = (attachmentId: string) => PREFIX + Buffer.from(attachmentId).toString('base64');

/** The attachment ID an image's data names, or undefined for the image's own bytes. */
export const attachmentOf = (data: string): string | undefined =>
  data.startsWith(PREFIX) ? Buffer.from(data.slice(PREFIX.length), 'base64').toString() : undefined;

const userEntry = (
  operationId: string | undefined,
  attachments: z.input<typeof NativeUserMessage>['attachments'],
): InputEntry => ({
  kind: USER_MESSAGE_KIND,
  // Pi drops an undefined `operationId` when it copies the entry's data.
  data: NativeUserMessage.parse({ operationId, attachments }),
});

export type MessageInput = {
  content: string | (TextContent | ImageContent)[];
  entry?: InputEntry;
  /** The attachments this call marked sent, which `Attachments.unmarkSent` gives back if Pi refuses the message. */
  marked: string[];
};

/**
 * What Pi gets for a message: its text, then a reference per image, placed as an entry that names the person's request
 * (`person`) and the images. Undefined when an attachment is not one of this session's or has no model copy.
 */
export function messageInput(
  store: Attachments,
  { operationId, text, attachments = [] }: Pick<SubmitMessageRequest, 'operationId' | 'text' | 'attachments'>,
  person: boolean,
): MessageInput | undefined {
  const sender = person ? operationId : undefined;

  if (attachments.length === 0) return { content: text, ...(person && { entry: userEntry(sender, []) }), marked: [] };
  const sent = store.markSent(attachments);

  return (
    sent && {
      content: [
        { type: 'text', text },
        ...sent.images.map(({ id, mediaType }): ImageContent => ({
          type: 'image',
          data: imageRef(id),
          mimeType: mediaType,
        })),
      ],
      entry: userEntry(sender, sent.images),
      marked: sent.marked,
    }
  );
}

/** A user message's images as content blocks that name their attachments. */
export function imageBlocks(record: EntryRecord): ContentBlock[] {
  const named = record.kind === USER_MESSAGE_KIND ? NativeUserMessage.safeParse(record.data) : undefined;

  return named?.success
    ? named.data.attachments.map(({ id, mediaType }) => ({ kind: 'image', attachmentId: id, mediaType }))
    : [];
}

const LEFT_OUT = 'This image was left out: the newer ones already fill what one request to the model may hold.';

/**
 * The messages as a model request carries them, with each reference replaced by the attachment's bytes, or by the note
 * that stands in for an image the model would refuse. The newest images come first: once `room` bytes of base64 are
 * used, every older one is a note.
 */
export async function withImages(
  messages: readonly Message[],
  imageOf: (attachmentId: string) => Promise<ModelImage>,
  room: number,
): Promise<Message[]> {
  let left = room;

  const show = async (block: ImageContent): Promise<TextContent | ImageContent> => {
    const id = attachmentOf(block.data);

    if (id === undefined) return block;
    const image: ModelImage = left > 0 ? await imageOf(id) : { note: LEFT_OUT };

    if ('note' in image) return { type: 'text', text: image.note };
    left -= image.data.length;

    return left < 0 ? { type: 'text', text: LEFT_OUT } : { type: 'image', ...image };
  };

  const shown: Message[] = [];

  for (const message of messages.toReversed()) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content)) {
      shown.push(message);
      continue;
    }

    const content: (TextContent | ImageContent)[] = [];

    for (const block of message.content.toReversed()) content.push(block.type === 'image' ? await show(block) : block);
    shown.push({ ...message, content: content.reverse() });
  }

  return shown.reverse();
}

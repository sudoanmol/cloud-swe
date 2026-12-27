import { AttachmentId, type ToolActivity } from '@cloud-swe/protocol';
import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { ImageContent, Message, TextContent } from '@earendil-works/pi-ai';

import { attachmentOf, type ToolResult } from '../harness/entries.ts';
import type { ModelImage } from './attachments.ts';

// ToolActivity.images' cap. An image past it is still in the result, but the app isn't told of it.
const LISTED_IMAGES = 100;

/** The attachments a tool's result shows, in its order. An image that names none isn't listed. */
export function toolImages({ content }: Pick<ToolResult, 'content'>): ToolActivity['images'] {
  const images = new Map<string, ToolActivity['images'][number]>();

  for (const block of content) {
    if (block.type !== 'image') continue;
    const attachmentId = AttachmentId.safeParse(attachmentOf(block.data));
    const mediaType = ImageMediaType.safeParse(block.mimeType);

    if (attachmentId.success && mediaType.success)
      images.set(attachmentId.data, { attachmentId: attachmentId.data, mediaType: mediaType.data });
  }

  return [...images.values()].slice(0, LISTED_IMAGES);
}

const LEFT_OUT = 'This image was left out: the newer ones already fill what one request to the model may hold.';

/** Where a chat's images are. */
export type Images = {
  modelImage: (attachmentId: string) => Promise<ModelImage>;
  /** How many characters of base64 the image takes in a request, or 0 for one the model gets a note for. */
  modelLength: (attachmentId: string) => number;
};

/**
 * How many of the oldest images are left out so that the rest fit in `room`. Leaving one out changes an old message, and
 * the provider's cache is lost from there on. So when they no longer fit, enough go to fill only half the room, and then
 * nothing changes until it is full again. It is worked out from the first image on, so more images never change what
 * was decided over the ones before.
 */
function leftOut(lengths: readonly number[], room: number): number {
  let first = 0;
  let used = 0;

  for (const [index, length] of lengths.entries()) {
    used += length;
    if (used <= room) continue;
    while (first < index && used > room / 2) used -= lengths[first++] ?? 0;
    if (used <= room) continue;
    first = index + 1;
    used = 0;
  }

  return first;
}

const imagesIn = (messages: readonly Message[]) =>
  messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.flatMap((block) => (block.type === 'image' ? (attachmentOf(block.data) ?? []) : []))
      : [],
  );

/** How many of the oldest images `withImages` leaves out. */
export const imagesLeftOut = (
  messages: readonly Message[],
  { modelLength }: Pick<Images, 'modelLength'>,
  room: number,
) => leftOut(imagesIn(messages).map(modelLength), room);

/**
 * The messages as a model request carries them, with each reference replaced by the attachment's bytes, or by the note
 * that stands in for an image the model would refuse, or for an old one that no longer fits in `room` characters.
 */
export async function withImages(messages: readonly Message[], images: Images, room: number): Promise<Message[]> {
  let left = imagesLeftOut(messages, images, room);

  const show = async (block: ImageContent): Promise<TextContent | ImageContent> => {
    const id = attachmentOf(block.data);

    if (id === undefined) return block;
    const image: ModelImage = left > 0 ? { note: LEFT_OUT } : await images.modelImage(id);
    left--;

    return 'note' in image ? { type: 'text', text: image.note } : { type: 'image', ...image };
  };

  const shown: Message[] = [];

  for (const message of messages) {
    if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content)) {
      shown.push(message);
      continue;
    }

    const content: (TextContent | ImageContent)[] = [];

    for (const block of message.content) content.push(block.type === 'image' ? await show(block) : block);
    shown.push({ ...message, content });
  }

  return shown;
}

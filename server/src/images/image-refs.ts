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

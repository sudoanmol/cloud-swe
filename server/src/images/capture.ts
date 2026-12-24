import { Buffer } from 'node:buffer';

import { ImageMediaType } from '@cloud-swe/protocol/attachments';

import { attachmentOf, imageRef, type ToolResult } from '../harness/entries.ts';
import { logFault } from '../lib/errors.ts';
import type { Attachments } from './attachments.ts';

type Block = ToolResult['content'][number];

/**
 * What stands in for an image in a result: a reference to the attachment it is stored as. An image that already names one
 * of the chat's attachments stays; a type the model can't take, or an image that can't be stored, becomes a note.
 */
async function kept(store: Attachments, image: Extract<Block, { type: 'image' }>): Promise<Block> {
  const { data, mimeType } = image;
  const id = attachmentOf(data);

  if (id !== undefined && store.file(id, 'model').ok) return image;
  const mediaType = ImageMediaType.safeParse(mimeType);

  if (!mediaType.success)
    return {
      type: 'text',
      text: `An image of type ${mimeType} was dropped: the model takes PNG, JPEG, GIF and WebP.`,
    };

  // A failed store must not leave the image's base64 in the result, which the transcript then keeps.
  try {
    const stored = await store.addToolImage({ mediaType: mediaType.data, bytes: Buffer.from(data, 'base64') });

    return { type: 'image', data: imageRef(stored), mimeType: mediaType.data };
  } catch (error) {
    logFault('Tool image store failed', error);

    return { type: 'text', text: 'An image could not be stored, so it was dropped.' };
  }
}

/** A tool's result with each image stored as an attachment of its own, so no transcript holds one. */
export const keepImages =
  (store: Attachments) =>
  async (result: ToolResult): Promise<ToolResult> => ({
    ...result,
    content: await Promise.all(
      result.content.map(async (block) => (block.type === 'image' ? kept(store, block) : block)),
    ),
  });

import { Buffer } from 'node:buffer';

import { attachmentOf, imageRef, type ToolResult } from '../harness/entries.ts';
import { logFault } from '../lib/errors.ts';
import type { Attachments } from './attachments.ts';
import { imageType, modelCopy } from './model-copy.ts';

// How many images one result may bring, and how much a chat keeps of them in all: they come from outside, without end.
const RESULT_IMAGES = 20;
const CHAT_BYTES = 500_000_000;

type Block = ToolResult['content'][number];

/**
 * What stands in for an image in a result: a reference to the attachment it is stored as. An image that already names one
 * of the chat's attachments stays; a type the model can't take, or an image that can't be stored, becomes a note. What is
 * stored is the copy that the model sees.
 */
async function kept(store: Attachments, image: Extract<Block, { type: 'image' }>): Promise<Block> {
  const { data } = image;
  const id = attachmentOf(data);

  if (id !== undefined && store.hasImage(id)) return image;
  const bytes = Buffer.from(data, 'base64');
  // Read from the bytes: an MCP server can write any type beside them.
  const mediaType = imageType(bytes);
  if (!mediaType) return { type: 'text', text: 'An image was dropped: the model takes PNG, JPEG, GIF and WebP.' };

  if (store.bytes() + bytes.length > CHAT_BYTES)
    return { type: 'text', text: 'An image was dropped: this chat holds as many as it can.' };

  // A failed store must not leave the image's base64 in the result, which the transcript then keeps.
  try {
    const copy = await modelCopy(bytes);
    const shown = copy ?? { mediaType, bytes };
    const stored = await store.addToolImage(shown, copy ? null : 'This image could not be read, so it is not shown.');

    return { type: 'image', data: imageRef(stored), mimeType: shown.mediaType };
  } catch (error) {
    logFault('Tool image store failed', error);

    return { type: 'text', text: 'An image could not be stored, so it was dropped.' };
  }
}

/** A tool's result with each image stored as an attachment of its own, so no transcript holds one. */
export const keepImages =
  (store: Attachments) =>
  async (result: ToolResult): Promise<ToolResult> => {
    const images = result.content.filter((block) => block.type === 'image');
    const first = new Set<Block>(images.slice(0, RESULT_IMAGES));
    const blocks = result.content.filter((block) => block.type !== 'image' || first.has(block));
    const content = await Promise.all(
      blocks.map(async (block) => (block.type === 'image' ? kept(store, block) : block)),
    );
    const dropped = images.length - first.size;

    if (dropped > 0)
      content.push({ type: 'text', text: `${dropped} more images were dropped: a result shows ${RESULT_IMAGES}.` });

    return { ...result, content };
  };

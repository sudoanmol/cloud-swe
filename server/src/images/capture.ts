import { Buffer } from 'node:buffer';

import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { CodemodeOutputItem } from '@earendil-works/pi-codemode';
import { type Extension, hook, type ToolExecutionResult, ToolTask } from '@earendil-works/pi-durable';

import { NativeImage } from '../core/pi-records.ts';
import { logFault } from '../lib/errors.ts';
import { copyJson } from '../lib/json.ts';
import type { Attachments } from './attachments.ts';
import { attachmentOf, imageRef } from './image-refs.ts';

type ToolImage = { data: string; mimeType: string };
type Json = ToolExecutionResult['details'];

// Pi's ImageContent or TextContent, as a type alias so it is also JSON.
type StoredImage = { type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string };

/** Stores an image and returns what stands in for it, or undefined when it is already stored. */
export type ImageStore = (image: ToolImage) => Promise<StoredImage | undefined>;

/**
 * The session's store for tool images: each becomes an attachment of its own, and its stand-in names it. An image
 * that already names one of the session's attachments stays; a type the model can't take, or an image the store
 * fails on, becomes a note, unstored.
 */
export const imageStore =
  (store: Attachments): ImageStore =>
  async ({ data, mimeType }) => {
    const id = attachmentOf(data);

    if (id !== undefined && store.file(id, 'model').ok) return undefined;
    const mediaType = ImageMediaType.safeParse(mimeType);

    if (!mediaType.success) {
      return {
        type: 'text',
        text: `An image of type ${mimeType} was dropped: the model takes PNG, JPEG, GIF and WebP.`,
      };
    }

    // A failed store must not leave the image's base64 in the result, which Pi then keeps in its records.
    try {
      const stored = await store.addToolImage({ mediaType: mediaType.data, bytes: Buffer.from(data, 'base64') });

      return { type: 'image', data: imageRef(stored), mimeType: mediaType.data };
    } catch (error) {
      logFault('Tool image store failed', error);

      return { type: 'text', text: 'An image could not be stored, so it was dropped.' };
    }
  };

/** Each distinct image in `values`, stored once, keyed by its data; undefined when nothing changed. */
async function storeAll(store: ImageStore, values: readonly (Json | ToolExecutionResult['output'])[]) {
  const found = new Map<string, ToolImage>();

  JSON.stringify(values, (_key, item: Json) => {
    const image = NativeImage.safeParse(item);

    if (!image.success) return item;
    found.set(image.data.data, image.data);

    return undefined;
  });

  const stored = await Promise.all([...found].map(async ([data, image]) => [data, await store(image)] as const));
  const changed = new Map(stored.flatMap(([data, image]) => (image ? [[data, image] as const] : [])));

  return changed.size === 0 ? undefined : changed;
}

/**
 * The result with each base64 image in its output, details and structured output replaced by what the store gave
 * for it, or undefined when there was nothing to store.
 */
async function storedResult(store: ImageStore, result: ToolExecutionResult): Promise<ToolExecutionResult | undefined> {
  const stored = await storeAll(store, [result.output, result.details, result.structuredOutput]);

  if (!stored) return undefined;

  const swap = (_key: string, item: Json): Json => {
    const image = NativeImage.safeParse(item);

    return (image.success && stored.get(image.data.data)) || item;
  };

  return {
    ...result,
    output: result.output?.map((block) => (block.type === 'image' ? (stored.get(block.data) ?? block) : block)),
    details: copyJson(result.details, swap),
    structuredOutput: copyJson(result.structuredOutput, swap),
  };
}

/**
 * Stores the images of every tool result, model-issued or nested, before Pi commits it. Pi selects every installed
 * extension, so its hook sees every call.
 */
export const imageHooks = (store: ImageStore): Extension => ({
  name: 'tool-images',
  hooks: [hook(ToolTask, { afterTool: (_call, result) => storedResult(store, result) })],
});

/**
 * A script's output with each image it showed stored. Code mode keeps the output in its own record before the tool's
 * result reaches `afterTool`, so this runs as the script ends.
 */
export async function storedOutput(store: ImageStore, output: CodemodeOutputItem[]): Promise<CodemodeOutputItem[]> {
  const stored = await storeAll(store, output);

  return stored ? output.map((item) => (item.type === 'image' ? (stored.get(item.data) ?? item) : item)) : output;
}

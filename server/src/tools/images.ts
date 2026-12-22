/**
 * Path: server/src/tools/images.ts
 * Used by: server/src/sessions/tool-images.ts, server/src/tools/{registry,scripts}.ts.
 * Purpose: The two places a tool's images pass before Pi stores them, every tool result and a code-mode script's output, each handing every base64 image to the session's image store and keeping what stands in for it.
 */

import { NativeImage } from '@cloud-swe/protocol/native';
import type { CodemodeOutputItem } from '@earendil-works/pi-codemode';
import { type Extension, hook, type ToolExecutionResult, ToolTask } from '@earendil-works/pi-durable';

export type ToolImage = { data: string; mimeType: string };

type Json = ToolExecutionResult['details'];

// Pi's ImageContent or TextContent, as a type alias so it is also JSON.
type StoredImage = { type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string };

/** Stores an image and returns what stands in for it, or undefined when it is already stored. */
export type ImageStore = (image: ToolImage) => Promise<StoredImage | undefined>;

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

  const rewrite = (value: Json): Json => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, swap)));

  return {
    ...result,
    output: result.output?.map((block) => (block.type === 'image' ? (stored.get(block.data) ?? block) : block)),
    details: rewrite(result.details),
    structuredOutput: rewrite(result.structuredOutput),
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

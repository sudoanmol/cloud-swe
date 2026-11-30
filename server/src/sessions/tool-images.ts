/**
 * Path: server/src/sessions/tool-images.ts
 * Used by: server/src/sessions/{thread,transcript}.ts.
 * Purpose: The images in a tool's result: their base64 replaced before any payload leaves the Thread, listed by index on the tool's activity, and served by that index from the result Pi already stores.
 */

import { HISTORY_PAGE_LIMIT, type ToolActivity } from '@cloud-swe/protocol';
import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import { NativeImage, NativeNestedResult, NativeToolOutput } from '@cloud-swe/protocol/native';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { type Conversation, type Cursor, LiveDoc, NestedCallDoc } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { apiError } from '../errors.ts';
import { requireConversation } from './pi.ts';

// ToolActivity.images' cap. An image past it is still in the result, but the app isn't told of it.
const LISTED_IMAGES = 100;

type FoundImage = { data: string; mimeType: string };

type Json = ToolActivity['details'];

/** A `JSON.stringify` replacer that puts `{ type: 'image', mimeType }` in place of each Pi image; `found` sees each in order. */
export const imageReplacer =
  (found?: (image: FoundImage) => void) =>
  (_key: string, item: Json): Json => {
    const image = NativeImage.safeParse(item);

    if (!image.success) return item;
    found?.(image.data);

    return { type: 'image', mimeType: image.data.mimeType };
  };

/**
 * A tool result's images in the order `ToolActivity.images` indexes them (content, then details, then structured
 * output), the ones the app can show listed, and its details and structured output without their base64.
 */
export function toolImages(result: NativeToolOutput) {
  const found: FoundImage[] = [];
  const replacer = imageReplacer((image) => found.push(image));

  const scrub = (value: Json): Json => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, replacer)));

  if (result.content !== undefined) JSON.stringify(result.content, replacer);
  const details = scrub(result.details);
  const structuredOutput = scrub(result.structuredOutput);

  const images: ToolActivity['images'] = found.flatMap(({ mimeType }, index) => {
    const mediaType = ImageMediaType.safeParse(mimeType);

    return mediaType.success ? [{ index, mediaType: mediaType.data }] : [];
  });

  return { details, structuredOutput, images: images.slice(0, LISTED_IMAGES), found };
}

/** The results of a conversation's finished nested calls among `callIds`, while their caller still runs. */
export async function nestedResults(harness: PiHarness, conversationId: string, callIds: ReadonlySet<string>) {
  const results = new Map<string, NativeNestedResult>();

  if (callIds.size === 0) return results;
  const pi = await harness.pi();
  const conversation = await requireConversation(harness, conversationId);
  const live = await pi.snapshot(LiveDoc, conversation.id, BG);

  // Use native typed parent IDs, never cast an unvalidated JSON number to a Pi TaskId.
  for (const slot of live?.nestedTools ?? []) {
    if (!callIds.has(slot.callId) || slot.status !== 'done') continue;
    const key = slot.callId.slice(slot.parentCallId.length + 1);
    const state = await pi.snapshot(NestedCallDoc, slot.parentTaskId, key, BG);

    if (state?.result) results.set(slot.callId, NativeNestedResult.parse(state.result));
  }

  return results;
}

/** A tool call's committed result in the conversation, newest first. */
async function committedResult(conversation: Conversation, toolCallId: string) {
  let cursor: Cursor | undefined;

  // ponytail: scans the whole transcript for an old call; an index by tool call ID if images of old calls get slow.
  do {
    const page = await conversation.entries({ order: 'descending' }, HISTORY_PAGE_LIMIT, cursor, BG);

    for (const record of page.items) {
      const message = record.model?.length === 1 ? record.model[0] : undefined;

      if (message?.role === 'toolResult' && message.toolCallId === toolCallId) {
        const output = NativeToolOutput.safeParse(message);

        return output.success ? output.data : undefined;
      }
    }

    cursor = page.next;
  } while (cursor);

  return undefined;
}

/**
 * The bytes of the image at `index` in a tool call's result: a running code-mode script's finished nested call, or a
 * committed result. Only a type `ToolActivity.images` lists is served.
 */
export async function toolImage(
  harness: PiHarness,
  conversation: Conversation,
  toolCallId: string,
  index: number,
): Promise<Response> {
  const nested = (await nestedResults(harness, String(conversation.id), new Set([toolCallId]))).get(toolCallId);
  const result = nested ?? (await committedResult(conversation, toolCallId));
  const image = result && toolImages(result).found[index];
  const mediaType = ImageMediaType.safeParse(image?.mimeType);

  if (!image || !mediaType.success) return apiError('not_found');

  return new Response(Buffer.from(image.data, 'base64'), {
    headers: {
      'Content-Type': mediaType.data,
      // A committed or finished result never changes.
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

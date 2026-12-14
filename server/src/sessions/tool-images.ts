/**
 * Path: server/src/sessions/tool-images.ts
 * Used by: server/src/sessions/{thread,transcript}.ts.
 * Purpose: The images in a tool's result: the session's store that makes each an attachment, the list of them on the tool's activity, and the replacer that keeps their data out of every payload that leaves the Thread.
 */

import { Buffer } from 'node:buffer';

import { AttachmentId, type ToolActivity } from '@cloud-swe/protocol';
import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import { NativeImage, NativeNestedResult, type NativeToolOutput } from '@cloud-swe/protocol/native';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import { LiveDoc, NestedCallDoc } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { logFault } from '../errors.ts';
import type { ImageStore, ToolImage } from '../tools/images.ts';
import { type AttachmentHost, attachmentOf, storedFile, storeToolImage } from './attachments.ts';
import { requireConversation } from './pi.ts';

// ToolActivity.images' cap. An image past it is still in the result, but the app isn't told of it.
const LISTED_IMAGES = 100;

type Json = ToolActivity['details'];

/** A `JSON.stringify` replacer that puts `{ type: 'image', mimeType }` in place of each Pi image; `found` sees each in order. */
export const imageReplacer =
  (found?: (image: ToolImage) => void) =>
  (_key: string, item: Json): Json => {
    const image = NativeImage.safeParse(item);

    if (!image.success) return item;
    found?.(image.data);

    return { type: 'image', mimeType: image.data.mimeType };
  };

/**
 * The session's store for tool images: each becomes an attachment of its own, and its stand-in names it. An image
 * that already names one of the session's attachments stays; a type the model can't take, or an image the store
 * fails on, becomes a note, unstored.
 */
export const imageStore =
  (host: AttachmentHost): ImageStore =>
  async ({ data, mimeType }) => {
    const id = attachmentOf(data);

    if (id !== undefined && (await storedFile(host.storage, id, 'model')).ok) return undefined;
    const mediaType = ImageMediaType.safeParse(mimeType);

    if (!mediaType.success) {
      return {
        type: 'text',
        text: `An image of type ${mimeType} was dropped: the model takes PNG, JPEG, GIF and WebP.`,
      };
    }

    // A failed store must not leave the image's base64 in the result, which Pi then keeps in its records.
    try {
      const stored = await storeToolImage(host, Buffer.from(data, 'base64'), mediaType.data);

      return { type: 'image', data: stored, mimeType: mediaType.data };
    } catch (error) {
      if (error instanceof Error) logFault('Tool image store failed', error);

      return { type: 'text', text: 'An image could not be stored, so it was dropped.' };
    }
  };

/**
 * A tool result's attachment images in the order the result holds them (content, then details, then structured
 * output), at most LISTED_IMAGES, and its details and structured output without image data. An image that names no
 * attachment is scrubbed but not listed.
 */
export function toolImages(result: NativeToolOutput) {
  const images = new Map<string, ToolActivity['images'][number]>();

  const replacer = imageReplacer(({ data, mimeType }) => {
    const attachmentId = AttachmentId.safeParse(attachmentOf(data));
    const mediaType = ImageMediaType.safeParse(mimeType);

    if (attachmentId.success && mediaType.success) {
      images.set(attachmentId.data, { attachmentId: attachmentId.data, mediaType: mediaType.data });
    }
  });

  const scrub = (value: Json): Json => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, replacer)));

  if (result.content !== undefined) JSON.stringify(result.content, replacer);
  const details = scrub(result.details);
  const structuredOutput = scrub(result.structuredOutput);

  return { details, structuredOutput, images: [...images.values()].slice(0, LISTED_IMAGES) };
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

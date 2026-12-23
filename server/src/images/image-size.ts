import type { ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { z } from 'zod';

export type MediaType = z.output<typeof ImageMediaType>;

/** The width and height an image's header declares, or undefined when the bytes are not an image of `mediaType`. */
export async function imageSize(bytes: Uint8Array, mediaType: MediaType) {
  // No pixel limit and no turning by EXIF: only the header is read, and each caller has a limit of its own.
  const image = new Bun.Image(bytes, { autoOrient: false, maxPixels: Number.MAX_SAFE_INTEGER });
  const found = await image.metadata().catch(() => undefined);

  return found && `image/${found.format}` === mediaType ? found : undefined;
}

/**
 * What Anthropic refuses, from its vision docs (2026-11-30): an image over 10 MB of base64, or over 8,000 px a side,
 * and once a request holds more than 20 images, one over 3,000 px a side (the bound its docs give for every platform).
 * Each request sends every image of the conversation again, so a long one always reaches the stricter bound.
 */
const MODEL_LIMITS = { base64Bytes: 10_000_000, side: 3000 } as const;

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Why the model would refuse this image, as the note it gets in its place, or null when it takes it. */
export async function withheldNote(bytes: Uint8Array, mediaType: MediaType): Promise<string | null> {
  const kind = mediaType.slice('image/'.length).toUpperCase();

  if (Math.ceil(bytes.length / 3) * 4 > MODEL_LIMITS.base64Bytes) {
    return `This ${kind} image is ${megabytes(bytes.length)}, over the model's image limit of ${megabytes((MODEL_LIMITS.base64Bytes / 4) * 3)}, so it was not sent.`;
  }

  const size = await imageSize(bytes, mediaType);

  if (!size) return `This file is not a readable ${kind} image, so it was not sent.`;

  if (size.width > MODEL_LIMITS.side || size.height > MODEL_LIMITS.side) {
    return `This ${kind} image is ${size.width}x${size.height} px, over the model's limit of ${MODEL_LIMITS.side} px a side, so it was not sent.`;
  }

  return null;
}

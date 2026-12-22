/**
 * Path: server/src/image-size.ts
 * Used by: server/src/attachments.ts, server/src/sessions/attachment-routes.ts.
 * Purpose: An image's width and height read from its header, and whether the model would refuse the image for its size.
 */

import { Buffer } from 'node:buffer';

import type { ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { z } from 'zod';

export type MediaType = z.output<typeof ImageMediaType>;

type Size = { width: number; height: number } | undefined;

const sized = (width: number, height: number): Size => (width > 0 && height > 0 ? { width, height } : undefined);

const asciiAt = (bytes: Uint8Array, offset: number, text: string) =>
  Buffer.from(bytes.subarray(offset, offset + text.length)).toString('latin1') === text;

function webpSize(bytes: Uint8Array, view: DataView): Size {
  if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) return undefined;

  if (asciiAt(bytes, 12, 'VP8 ')) return sized(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);

  if (asciiAt(bytes, 12, 'VP8L')) {
    const bits = view.getUint32(21, true);

    return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }

  if (!asciiAt(bytes, 12, 'VP8X')) return undefined;

  return sized((view.getUint32(24, true) & 0xff_ff_ff) + 1, (view.getUint32(27, true) & 0xff_ff_ff) + 1);
}

function jpegSize(view: DataView): Size {
  if (view.getUint16(0) !== 0xff_d8) return undefined;

  for (let offset = 2; offset + 9 <= view.byteLength;) {
    const marker = view.getUint8(offset + 1);

    if (view.getUint8(offset) !== 0xff) return undefined;

    if (marker === 0xff) {
      offset++;
      continue;
    }

    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return sized(view.getUint16(offset + 7), view.getUint16(offset + 5));
    }

    offset += 2 + view.getUint16(offset + 2);
  }

  return undefined;
}

/**
 * The width and height an image's header declares, read without decoding it, or undefined when the bytes are not an
 * image of `mediaType`: PNG's IHDR, GIF's screen, WebP's VP8, VP8L or VP8X chunk, JPEG's first SOF segment.
 */
export function imageSize(bytes: Uint8Array, mediaType: MediaType): Size {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  try {
    switch (mediaType) {
      case 'image/png':
        return view.getUint32(0) === 0x89_50_4e_47 && asciiAt(bytes, 12, 'IHDR')
          ? sized(view.getUint32(16), view.getUint32(20))
          : undefined;
      case 'image/gif':
        return asciiAt(bytes, 0, 'GIF8') ? sized(view.getUint16(6, true), view.getUint16(8, true)) : undefined;
      case 'image/webp':
        return webpSize(bytes, view);
      case 'image/jpeg':
        return jpegSize(view);
    }
  } catch {
    // A header cut short reads past the end.
    return undefined;
  }
}

/**
 * What Anthropic refuses, from its vision docs (2026-11-30): an image over 10 MB of base64, or over 8,000 px a side,
 * and once a request holds more than 20 images, one over 3,000 px a side (the bound its docs give for every platform).
 * Each request sends every image of the conversation again, so a long one always reaches the stricter bound.
 */
const MODEL_LIMITS = { base64Bytes: 10_000_000, side: 3000 } as const;

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Why the model would refuse this image, as the note it gets in its place, or null when it takes it. */
export function withheldNote(bytes: Uint8Array, mediaType: MediaType): string | null {
  const kind = mediaType.slice('image/'.length).toUpperCase();

  if (Math.ceil(bytes.length / 3) * 4 > MODEL_LIMITS.base64Bytes) {
    return `This ${kind} image is ${megabytes(bytes.length)}, over the model's image limit of ${megabytes((MODEL_LIMITS.base64Bytes / 4) * 3)}, so it was not sent.`;
  }

  const size = imageSize(bytes, mediaType);

  if (!size) return `This file is not a readable ${kind} image, so it was not sent.`;

  if (size.width > MODEL_LIMITS.side || size.height > MODEL_LIMITS.side) {
    return `This ${kind} image is ${size.width}x${size.height} px, over the model's limit of ${MODEL_LIMITS.side} px a side, so it was not sent.`;
  }

  return null;
}

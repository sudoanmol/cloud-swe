import { Buffer } from 'node:buffer';

import type { ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { z } from 'zod';

import { oneAtATime } from '../lib/concurrency.ts';

export type MediaType = z.output<typeof ImageMediaType>;
export type ImageCopy = { mediaType: MediaType; bytes: Uint8Array };

/**
 * What an image is at most when it goes to the model. Anthropic downscales past `side` anyway, and refuses one over 3,000
 * px a side once a request holds more than 20 images (its vision docs, 2026-12-31): a long chat always gets there. A
 * request has room for 20 to 32 MB of all its images together, in base64, so each is kept well below that.
 */
const MODEL_LIMITS = { side: 2576, bytes: 2 * 1024 * 1024 } as const;

/** The most pixels that are decoded, at four bytes of memory each. Phones make up to 50 million. */
const MAX_PIXELS = 64_000_000;
/** The longest side and the quality of a copy, best first. Only noise needs the last, which fits whatever it shows. */
const TRIES = [
  [MODEL_LIMITS.side, 90],
  [MODEL_LIMITS.side, 75],
  [MODEL_LIMITS.side, 50],
  [1280, 50],
] as const;

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** The image type a file's first bytes say it has, whatever its name. */
export function imageType(bytes: Buffer): MediaType | undefined {
  const at = (offset: number, text: string) => bytes.toString('latin1', offset, offset + text.length) === text;

  if (bytes.subarray(0, 8).equals(PNG)) return 'image/png';
  if (bytes.length > 3 && bytes.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';

  return undefined;
}

/**
 * Whether a model takes the file as it is. It refuses a PNG that moves, and doesn't turn a photo that only its EXIF says
 * to turn. A JPEG without its end was cut short, which decodes without a word.
 */
function isPlain(bytes: Buffer, type: MediaType): boolean {
  if (type === 'image/png') {
    const mark = bytes.indexOf('acTL');

    return mark === -1 || mark > bytes.indexOf('IDAT');
  }

  return type !== 'image/jpeg' || (!bytes.includes('Exif\0\0') && bytes.includes(Buffer.from('ffd9', 'hex')));
}

const open = (bytes: Uint8Array) => new Bun.Image(bytes, { maxPixels: MAX_PIXELS });
const inTurn = oneAtATime();

async function copyOf(bytes: Buffer): Promise<ImageCopy | undefined> {
  const type = imageType(bytes);
  if (!type) return undefined;

  try {
    const { width, height } = await open(bytes).metadata();
    const fits = Math.max(width, height) <= MODEL_LIMITS.side && bytes.length <= MODEL_LIMITS.bytes;

    if (fits && isPlain(bytes, type)) {
      // Its header can be fine and the rest not, which only shows when all of it is decoded.
      await open(bytes).resize(16, 16, { fit: 'fill' }).webp().bytes();

      return { mediaType: type, bytes };
    }

    for (const [side, quality] of TRIES) {
      const copy = await open(bytes)
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality })
        .bytes();
      if (copy.length <= MODEL_LIMITS.bytes) return { mediaType: 'image/webp', bytes: copy };
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The image as the model gets it: the same bytes when it takes them, or a smaller copy. Undefined for what is no image it
 * could be shown. One at a time, because a decoded image takes up to 256 MB.
 */
export const modelCopy = (bytes: Buffer): Promise<ImageCopy | undefined> => inTurn('decode', () => copyOf(bytes));

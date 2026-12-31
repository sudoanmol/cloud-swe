import type { ATTACHMENT_LIMITS, ImageMediaType } from '@cloud-swe/protocol/attachments';
import type { z } from 'zod';

type MediaType = z.infer<typeof ImageMediaType>;
type Limits = typeof ATTACHMENT_LIMITS;

const MODEL_BYTES: Limits['modelBytes'] = 5 * 1024 * 1024;
const MODEL_EDGE: Limits['modelEdge'] = 2576;
const ORIGINAL_BYTES: Limits['originalBytes'] = 20 * 1024 * 1024;
export const MOST_PICTURES: Limits['perMessage'] = 5;
const TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] satisfies readonly MediaType[];

/** For a file dialog. A phone turns its own format into one of these by itself. */
export const PICTURE_TYPES = TYPES.join(',');

/** An image on its way into a message. */
export type Picture = {
  id: string;
  name: string;
  /** What the model gets. */
  model: Blob;
  /** The image as it was, when the model gets a smaller one. */
  original: Blob | undefined;
  /** Shows it on this page. */
  url: string;
};

/** The image in a size that every model takes. */
async function shrink(image: ImageBitmap): Promise<Blob> {
  const scale = Math.min(1, MODEL_EDGE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser can’t read the image.');
  // A JPEG has no transparency, and would show it black.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('This browser can’t read the image.'))),
      'image/jpeg',
      0.9,
    );
  });
}

export async function toPicture(file: File): Promise<Picture> {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error(`“${file.name}” isn’t an image. Only images can be attached.`);
  });

  const isKnown = TYPES.includes(file.type);
  const fits = isKnown && file.size <= MODEL_BYTES && Math.max(image.width, image.height) <= MODEL_EDGE;
  const model = fits ? file : await shrink(image);
  image.close();

  // react-doctor-disable-next-line react-doctor/no-create-object-url-without-revoke -- `release` does, once the image is out of the draft.
  const url = URL.createObjectURL(model);

  return {
    id: crypto.randomUUID(),
    name: file.name,
    model,
    original: !fits && isKnown && file.size <= ORIGINAL_BYTES ? file : undefined,
    url,
  };
}

/** Frees the memory of images that no message has any more. */
export function release(pictures: readonly Picture[]) {
  for (const { url } of pictures) URL.revokeObjectURL(url);
}

// What a file is before it is uploaded: its name, and what becomes of a photo or of a long text.

/** The longest text of a message. */
export const MOST_TEXT = 64_000;
/** From here on a pasted text is a file: nobody reads it in the field, and the agent can search a file. */
const LONG_PASTE_BYTES = 32 * 1024;
const MOST_NAME = 255;
/** The longest edge that a model sees, and so what the server would make of it. */
const MOST_EDGE = 2576;

/** A name that the server takes, which takes no folder and no control character. */
export function plainName(name: string) {
  const plain = name.replaceAll(/[/\\\p{Cc}]/gu, '_').toWellFormed();
  if (plain.length <= MOST_NAME) return plain || 'file';
  const ending = /\.[^.]{1,20}$/.exec(plain)?.[0] ?? '';

  return plain.slice(0, MOST_NAME - ending.length).toWellFormed() + ending;
}

/** Whether it is in an iPhone's own format, which no model takes. */
export const isPhoto = ({ name, type }: File) => /^image\/hei[cf]/.test(type) || /\.hei[cf]$/i.test(name);

/** A photo as a JPEG, where the browser can read it. Only Safari can: elsewhere it goes as it is, for the agent to open. */
export async function asShown(photo: File): Promise<Blob | undefined> {
  const image = await createImageBitmap(photo).catch(() => undefined);
  if (!image) return undefined;
  const scale = Math.min(1, MOST_EDGE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? undefined), 'image/jpeg', 0.9);
  });
}

/** Whether a pasted text becomes a file, when the field would then hold `length` characters. */
export const isLongPaste = (pasted: string, length: number) =>
  length > MOST_TEXT || new Blob([pasted]).size >= LONG_PASTE_BYTES;

/** The text as a file, with a name that none of `names` is. */
export function textFile(text: string, names: readonly string[]) {
  const taken = new Set(names);
  let name = 'pasted-text.txt';
  for (let count = 2; taken.has(name); count++) name = `pasted-text-${count}.txt`;

  return new File([text], name, { type: 'text/plain' });
}

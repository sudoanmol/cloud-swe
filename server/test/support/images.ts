import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

import { headers } from './rig.ts';

const auth = { Authorization: headers.Authorization };

/** Where a file the person attached is until a message names it. */
export const uploadPath = (id: string, name?: string) =>
  `/v1/attachments/${id}${name === undefined ? '' : `?${new URLSearchParams({ name }).toString()}`}`;

export const attachmentPath = (sessionId: string, id: string, original = false) =>
  `/v1/sessions/${sessionId}/attachments/${id}${original ? '/original' : ''}`;

/** Attaches a file, on the server at `base`. */
export const upload = (
  base: string,
  id: string,
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
  { name = 'picture.png', type = 'image/png' }: { name?: string; type?: string } = {},
) => fetch(new URL(uploadPath(id, name), base), { method: 'PUT', headers: { ...auth, 'Content-Type': type }, body });

/** A file that was attached and not sent: what the server says of it, or its picture, or that it is dropped. */
export const waiting = (base: string, id: string, { part = '', method = 'GET' } = {}) =>
  fetch(new URL(uploadPath(id) + part, base), { method, headers: auth });

export const download = (base: string, sessionId: string, id: string, original = false) =>
  fetch(new URL(attachmentPath(sessionId, id, original), base), { headers: auth });

/** Random colours, `width` by `height`, for an encoder to take. */
const picture = (width: number, height: number) => new Bun.Image(realPng(64, 64)).resize(width, height);
export const jpeg = async (width: number, height: number) => Buffer.from(await picture(width, height).jpeg().bytes());
export const webp = async (width: number, height: number) => Buffer.from(await picture(width, height).webp().bytes());

/** A PNG that decodes: every pixel `rgb`, or random ones, so each image's base64 is its own. */
export function realPng(width: number, height: number, rgb?: readonly [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));

    return Buffer.concat([length, body, crc]);
  };

  // 8 bits a channel, RGB; each row starts with its filter, none.
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const row = () =>
    Buffer.concat([Buffer.alloc(1), rgb ? Buffer.alloc(width * 3, Buffer.from(rgb)) : randomBytes(width * 3)]);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

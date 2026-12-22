/**
 * Path: server/test/images.ts
 * Used by: server/test/attachment-files.test.ts.
 * Purpose: Image files that declare a size: a real header of each type, then random bytes. The server reads only the header.
 */

import { randomBytes } from 'node:crypto';

export function png(width: number, height: number, padding = 1000) {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);

  return Buffer.concat([header, randomBytes(padding)]);
}

export function jpeg(width: number, height: number, padding = 1000) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0', 'latin1'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;

  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, randomBytes(padding)]);
}

export function webp(width: number, height: number, padding = 1000) {
  const header = Buffer.alloc(30);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(22 + padding, 4);
  header.write('WEBP', 8, 'latin1');
  header.write('VP8X', 12, 'latin1');
  header.writeUInt32LE(10, 16);
  header.writeUIntLE(width - 1, 24, 3);
  header.writeUIntLE(height - 1, 27, 3);

  return Buffer.concat([header, randomBytes(padding)]);
}

export function gif(width: number, height: number, padding = 1000) {
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 'latin1');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);

  return Buffer.concat([header, randomBytes(padding)]);
}

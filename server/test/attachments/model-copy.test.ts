import assert from 'node:assert/strict';
import test from 'node:test';

import { imageType, modelCopy } from '../../src/attachments/model-copy.ts';
import { jpeg, realPng, webp } from '../support/images.ts';

const sizeOf = async (bytes: Uint8Array) => {
  const { width, height } = await new Bun.Image(bytes).metadata();

  return [width, height];
};

test('an image that the model takes goes to it as it is', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

  for (const bytes of [realPng(2576, 2), realPng(1, 2576), await jpeg(1200, 900), await webp(900, 1200), gif]) {
    const copy = await modelCopy(bytes);
    assert.equal(copy?.bytes, bytes);
    assert.equal(copy.mediaType, imageType(bytes));
  }
});

test('one that is too wide, too tall or too heavy is made smaller', async () => {
  const wide = await modelCopy(realPng(5000, 2500, [200, 30, 30]));
  assert.equal(wide?.mediaType, 'image/webp');
  assert.deepEqual(await sizeOf(wide.bytes), [2576, 1288]);
  const thin = await modelCopy(realPng(2, 9000, [200, 30, 30]));
  assert.deepEqual(await sizeOf(thin?.bytes ?? Buffer.alloc(0)), [1, 2576]);

  // Random pixels, which no format makes small.
  const heaviest = await modelCopy(realPng(2576, 2576));
  assert.ok(heaviest && heaviest.bytes.length <= 2 * 1024 * 1024);
  const heavy = realPng(1400, 1400);
  const lighter = await modelCopy(heavy);
  assert.deepEqual(await sizeOf(lighter?.bytes ?? Buffer.alloc(0)), [1400, 1400]);
  assert.ok(lighter && lighter.bytes.length <= 2 * 1024 * 1024);
});

test('a photo is turned the way its camera says, a cut JPEG ends properly, and a PNG stands still', async () => {
  const photo = await jpeg(400, 200);
  // EXIF with one entry: orientation 6, a quarter turn.
  const exif = Buffer.from('ffe1002245786966000049492a000800000001001201030001000000060000000000000000', 'hex');
  const turned = await modelCopy(Buffer.concat([photo.subarray(0, 2), exif, photo.subarray(2)]));
  assert.deepEqual(await sizeOf(turned?.bytes ?? Buffer.alloc(0)), [200, 400]);

  const cut = await modelCopy(photo.subarray(0, photo.length - 200));
  assert.equal(cut?.mediaType, 'image/webp');

  const still = realPng(20, 10);
  // `acTL` before the pixels says that it moves. Its length and checksum are right.
  const moves = Buffer.from('000000086163544c0000000100000000b42de9a0', 'hex');
  const copy = await modelCopy(Buffer.concat([still.subarray(0, 33), moves, still.subarray(33)]));
  assert.equal(copy?.mediaType, 'image/webp');
});

test('what only looks like an image has no copy', async () => {
  const image = realPng(200, 200);

  for (const bytes of [
    Buffer.from('plain text'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'),
    image.subarray(0, 40),
    image.subarray(0, image.length / 2),
    Buffer.alloc(0),
  ])
    assert.equal(await modelCopy(bytes), undefined);

  // A few hundred bytes that say they are 30,000 by 30,000 pixels would take 3.6 GB.
  const bomb = Buffer.from(image);
  bomb.writeUInt32BE(30_000, 16);
  bomb.writeUInt32BE(30_000, 20);
  assert.equal(await modelCopy(bomb), undefined);
});

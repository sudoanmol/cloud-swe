/**
 * Path: specs/ts/output-slice.tla.ts
 * Used by: TLA-ts, run by hand (see Models in AGENTS.md).
 * Purpose: Checks the real outputSlice() as a reader pages through a background command's output with `end` as the next offset, while the output grows and its kept window slides.
 */

import { outputSlice } from '../../server/src/sandbox/output-slice.ts';

// TLA-ts has no TextEncoder or TextDecoder, so these stand in: plain UTF-8, and U+FFFD for a broken sequence.
class Utf8Encoder {
  encode(text: string) {
    const out: number[] = [];

    for (const ch of text) {
      const c = ch.codePointAt(0) ?? 0;

      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }

    return new Uint8Array(out);
  }
}

/** How many bytes the UTF-8 sequence that starts with `b` takes; 0 for a byte that can't start one. */
function sequenceLength(b: number) {
  if (b < 0x80) return 1;

  if (b >= 0xf0) return 4;

  if (b >= 0xe0) return 3;

  if (b >= 0xc0) return 2;

  return 0;
}

class Utf8Decoder {
  decode(bytes: Uint8Array) {
    let text = '';
    let at = 0;

    while (at < bytes.length) {
      const b = bytes[at] ?? 0;
      const size = sequenceLength(b);
      const rest = [...bytes.subarray(at + 1, at + size)];

      if (size === 0 || at + size > bytes.length || rest.some((x) => (x & 0xc0) !== 0x80)) {
        text += '\uFFFD';
        at += 1;
        continue;
      }

      let c = size === 1 ? b : b & (0xff >> (size + 1));

      for (const x of rest) c = (c << 6) | (x & 63);
      text += String.fromCodePoint(c);
      at += size;
    }

    return text;
  }
}

Object.assign(globalThis, { TextEncoder: Utf8Encoder, TextDecoder: Utf8Decoder });

const bytesOf = (text: string) => [...new Utf8Encoder().encode(text)];

// Bounds: at most 8 bytes of output; the supervisor keeps the last 5 bytes, cut to start on a character.
const MAX = 8;
const KEEP = 5;

let full = '';

// The reader: the next offset it asks for, what it was shown, and what it was told was skipped.
let offset = 0;
let shownBytes = 0;
let skipped = 0;
let reported = 0;
let exact = true;

/** The supervisor's kept tail: the last KEEP bytes, starting on a character boundary. */
function windowOf(text: string) {
  const bytes = bytesOf(text);
  let start = Math.max(0, bytes.length - KEEP);

  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;

  return new Utf8Decoder().decode(new Uint8Array(bytes.slice(start)));
}

export const write = (chunk: 'a' | '\n' | '😀') => {
  if (bytesOf(full + chunk).length > MAX) return;
  full += chunk;
};

export const read = (bytes: 4 | 5, lines: 1 | 2) => {
  const total = bytesOf(full);
  const slice = outputSlice(windowOf(full), total.length, offset, { bytes, lines });

  if (slice.end === offset) return;
  const expected = new Utf8Decoder().decode(new Uint8Array(total.slice(slice.offset, slice.end)));

  exact = exact && slice.text === expected && !slice.text.includes('\uFFFD');
  shownBytes += bytesOf(slice.text).length;
  skipped += slice.offset - offset;
  reported += slice.skippedBytes;
  offset = slice.end;
};

/** Each page is exactly the output's bytes between its offset and end, decoded without a broken character. */
export const pagesAreExact = () => exact;

/** Every byte before the reader's offset was shown once or reported skipped: no gap, no repeat. */
export const nothingLostOrRepeated = () => shownBytes + skipped === offset;

/** What the reader is told was skipped (skippedBytes) is what it actually jumped over. */
export const skipsReported = () => reported === skipped;

/** The reader never passes the end of the output. */
export const offsetInRange = () => offset <= bytesOf(full).length;

/**
 * Path: server/src/sandbox/output-slice.ts
 * Used by: server/src/sessions/background.ts, server/src/tools/background.ts.
 * Purpose: Cuts one read out of a background command's kept output: from a byte offset or the newest that fits, within a byte and a line limit, on character boundaries.
 */

/** The most one read returns: a count of bytes, and of the newlines among them. */
export type SliceLimit = { bytes: number; lines: number };

const NEWLINE = 10;

const midCharacter = (byte: number | undefined) => ((byte ?? 0) & 0xc0) === 0x80;

/** Where the newest output within `limit` starts: the last `limit.lines` lines, or fewer if they pass `limit.bytes`. */
function newestStart(bytes: Uint8Array, limit: SliceLimit) {
  const floor = Math.max(0, bytes.length - limit.bytes);
  let lines = 0;

  // The last byte may be the newline that ends the last line, so it starts no line of its own.
  for (let index = bytes.length - 2; index >= floor; index--) {
    if (bytes[index] === NEWLINE && ++lines === limit.lines) return index + 1;
  }

  return floor;
}

/**
 * The part of a command's output from byte `offset`, within `limit`, out of `window`: the newest output, which ends at
 * byte `outputBytes`. Without an offset it is the newest output that fits. It starts on a character boundary; what was
 * asked for before the window is skipped. `end` is where the next read starts.
 */
export function outputSlice(
  window: string,
  outputBytes: number,
  offset?: number,
  limit: SliceLimit = { bytes: Number.POSITIVE_INFINITY, lines: Number.POSITIVE_INFINITY },
) {
  const bytes = new TextEncoder().encode(window);
  const windowStart = Math.max(0, outputBytes - bytes.length);
  const from = offset ?? windowStart + newestStart(bytes, limit);
  let index = Math.min(Math.max(from, windowStart), outputBytes) - windowStart;

  while (index < bytes.length && midCharacter(bytes[index])) index++;
  let end = Math.min(bytes.length, index + limit.bytes);

  while (end < bytes.length && midCharacter(bytes[end])) end--;
  let lines = 0;

  for (let at = bytes.indexOf(NEWLINE, index); at !== -1 && at < end; at = bytes.indexOf(NEWLINE, at + 1)) {
    if (++lines === limit.lines) end = at + 1;
  }

  return {
    offset: windowStart + index,
    end: windowStart + end,
    outputBytes,
    skippedBytes: Math.max(0, windowStart - from),
    text: new TextDecoder().decode(bytes.subarray(index, end)),
  };
}

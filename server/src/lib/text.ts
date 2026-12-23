/** `text` as one word of a shell command. */
export const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/** At most `length` UTF-16 units of `text`, as every limit counts them, with no half of a surrogate pair at a cut. */
export const cutText = (text: string, length: number, start = 0) =>
  text.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');

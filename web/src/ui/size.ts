/** How large a file is, in the units of the limit: 50 MB is 50 × 1024 × 1024. */
export function sizeOf(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, 'KB'] : [bytes / 1024 ** 2, 'MB'];

  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

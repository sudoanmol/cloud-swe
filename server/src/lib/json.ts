/** A plain JSON copy of a value, each part as `replacer` leaves it, without its undefined fields. */
export function copyJson<T>(value: T, replacer?: (key: string, value: any) => unknown): T;
export function copyJson<T>(value: unknown, replacer?: (key: string, value: any) => unknown): T;
export function copyJson(value: unknown, replacer?: (key: string, value: any) => unknown) {
  const copy: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value, replacer));

  return copy;
}

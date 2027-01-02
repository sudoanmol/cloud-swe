import { useSyncExternalStore } from 'react';

import { keep } from './kept.ts';
import { listeners } from './listeners.ts';

/** One choice that this browser keeps, also after a reload. */
export type Remembered<T> = {
  read: () => T;
  write: (value: T) => void;
  subscribe: (changed: () => void) => () => void;
};

/** `isValid` turns away what an older build wrote. */
export function remembered<T>(key: string, first: T, isValid: (value: unknown) => value is T): Remembered<T> {
  const { tell, subscribe } = listeners();

  const saved = (): T => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');

      return isValid(value) ? value : first;
    } catch {
      return first;
    }
  };

  let current: { value: T } | undefined;

  return {
    // The same object each time, as React compares it.
    read: () => (current ??= { value: saved() }).value,
    write(value) {
      current = { value };
      keep(key, JSON.stringify(value));
      tell();
    },
    subscribe,
  };
}

export function useRemembered<T>({ read, write, subscribe }: Remembered<T>) {
  return [useSyncExternalStore(subscribe, read), write] as const;
}

export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
export const isText = (value: unknown): value is string => typeof value === 'string';
export const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

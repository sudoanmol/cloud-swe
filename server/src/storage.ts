/**
 * Path: server/src/storage.ts
 * Used by: server/src/{credentials,environments,follow-ups,thread-store}.ts, server/src/git/{access,clone,repos}.ts, server/src/sandbox/{background,command-records,egress}.ts, server/src/sessions/{attachments,catalog-store,cut-requests,title}.ts, server/src/tools/{questions,secret-requests}.ts.
 * Purpose: The key-value shapes Durable Object storage and its transactions both satisfy, parsed reads over them, and work done one at a time per Thread.
 */

import { Effect, Semaphore } from 'effect';
import type { z } from 'zod';

// Callers keep their atomicity by passing a transaction, and tests can use a Map.
export type KvReader = { get<T>(key: string): Promise<T | undefined> };

export type KvWriter = { put<T>(key: string, value: T): Promise<void> };

export type KvLister = { list<T>(options: { prefix: string }): Promise<Map<string, T>> };

export type KvDeleter = { delete(key: string): Promise<boolean> };

/** Storage that runs `change` as one transaction. Durable Object storage runs them one at a time. */
export type KvTransactions = {
  transaction<T>(change: (tx: KvReader & KvWriter & KvDeleter) => Promise<T>): Promise<T>;
};

/** The stored value parsed with `schema`, or undefined when the key is absent. */
export async function readParsed<S extends z.ZodType>(
  storage: KvReader,
  key: string,
  schema: S,
): Promise<z.output<S> | undefined> {
  const raw = await storage.get<unknown>(key);

  return raw === undefined ? undefined : schema.parse(raw);
}

/** Every value under `prefix`, parsed with `schema`, in key order. */
export async function listParsed<S extends z.ZodType>(
  storage: KvLister,
  prefix: string,
  schema: S,
): Promise<z.output<S>[]> {
  const rows = await storage.list<unknown>({ prefix });

  return [...rows.values()].map((raw) => schema.parse(raw));
}

/** Runs work one at a time for each Thread, named by its storage: a call waits for the one before it, failed or not. */
export function oneAtATime() {
  const locks = new WeakMap<KvReader, Semaphore.Semaphore>();

  return <T>(storage: KvReader, work: () => Promise<T>): Promise<T> => {
    const lock = locks.get(storage) ?? Semaphore.makeUnsafe(1);
    locks.set(storage, lock);

    return Effect.runPromise(lock.withPermit(Effect.promise(work)));
  };
}

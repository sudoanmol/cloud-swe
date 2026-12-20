/**
 * Path: server/src/sessions/file-outbox.ts
 * Used by: server/src/sessions/{attachments,file-deletes,thread}.ts.
 * Purpose: The Thread's outbox of attachment R2 keys owed a delete, and the transaction wrapper that arms the cleanup job before any outbox write commits.
 */

import { StoredFileDeletes } from '@cloud-swe/protocol/storage';

import { type KvReader, type KvWriter, readParsed } from '../storage.ts';

export const OUTBOX = 'pending-file-deletes';

export const owedKeys = async (storage: KvReader) => (await readParsed(storage, OUTBOX, StoredFileDeletes))?.keys ?? [];

/** Adds files to the outbox, in the transaction that drops the row naming them. */
export async function oweDeletes(tx: KvReader & KvWriter, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const owed = await owedKeys(tx);

  await tx.put(OUTBOX, StoredFileDeletes.parse({ keys: [...new Set([...owed, ...keys])] }));
}

/** Runs a transaction that may write to the file-delete outbox, arming the retry job before any outbox write commits. */
export async function withArmedDeletes<Tx, T>(
  storage: { transaction<R>(change: (tx: Tx) => Promise<R>): Promise<R> },
  arm: (() => Promise<void>) | undefined,
  run: (tx: Tx, armed: boolean) => Promise<T | undefined>,
): Promise<T> {
  let armed = arm === undefined;

  for (;;) {
    const result = await storage.transaction((tx) => run(tx, armed));

    if (result !== undefined) return result;
    await arm?.();
    armed = true;
  }
}

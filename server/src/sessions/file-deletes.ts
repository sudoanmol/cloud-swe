/**
 * Path: server/src/sessions/file-deletes.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: The Thread's outbox of attachment files owed an R2 delete, and the durable job that retries it until R2 confirms every one, so an evicted or duplicate file never outlives its row.
 */

import { StoredFileDeletes } from '@cloud-swe/protocol/storage';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { logFault } from '../errors.ts';
import { PollingJob } from '../polling-job.ts';
import { OUTBOX, owedKeys } from './file-outbox.ts';

// R2 deletes at most this many keys in one call.
const R2_DELETE_LIMIT = 1000;

const Interval = z.coerce.number().positive().default(300);

type FileDeleteHost = {
  env: Pick<Env, 'ATTACHMENTS' | 'FILE_CLEANUP_INTERVAL_SECONDS'>;
  storage: DurableObjectStorage;
};

/** Deletes owed files from R2 and forgets the ones it confirmed; returns whether any are left. Throws when R2 fails. */
async function deleteOwed(host: FileDeleteHost): Promise<boolean> {
  const batch = (await owedKeys(host.storage)).slice(0, R2_DELETE_LIMIT);

  if (batch.length === 0) return false;
  await host.env.ATTACHMENTS.delete(batch);

  return host.storage.transaction(async (tx) => {
    const left = (await owedKeys(tx)).filter((key) => !batch.includes(key));

    if (left.length === 0) await tx.delete(OUTBOX);
    else await tx.put(OUTBOX, StoredFileDeletes.parse({ keys: left }));

    return left.length > 0;
  });
}

/** Retries the outbox every FILE_CLEANUP_INTERVAL_SECONDS until it is empty. */
export function fileCleanupJob(host: () => FileDeleteHost) {
  const job = new PollingJob({
    capability: 'file-cleanup',
    job: 'file-cleanup',
    step: () => deleteOwed(host()),
    everyMs: () => Interval.parse(host().env.FILE_CLEANUP_INTERVAL_SECONDS) * 1000,
  });

  /** Arms the retry job before an outbox write commits, so a crash right after still deletes the owed files. */
  const arm = () => job.watch();

  /**
   * Deletes what the outbox holds now. The job is armed first, so a failed delete, or a crash between the row change
   * and R2, is retried; when this one succeeds, the job's first run finds nothing and ends.
   */
  const settle = async () => {
    await arm();
    // The error says nothing about the keys; logFault keeps only its name.
    await deleteOwed(host()).catch((error) => {
      if (error instanceof Error) logFault('Attachment file delete failed', error);
    });
  };

  return { job, arm, settle };
}

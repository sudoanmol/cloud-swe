import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { ATTACHMENT_LIMITS, ImageMediaType } from '@cloud-swe/protocol/attachments';
import { z } from 'zod';

import { encode, type StateDb } from '../db/state.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import { type MediaType, withheldNote } from './image-size.ts';

// One file of an attachment on disk, whose name comes from the attachment's ID: its type, its size, and the hash that
// tells a retry's bytes from other bytes.
const StoredImageFile = z.strictObject({
  mediaType: ImageMediaType,
  bytes: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

// An attachment: its files, each set when uploaded, and whether a message has named
// it. A sent attachment stays for the session's life, since every later model request fetches it again. A tool's image
// is one too, sent from the start. `withheld` is the note the model gets in place of an image it would refuse; an
// upload is checked before it is stored, so its note is always null.
export const StoredAttachment = z.object({
  model: StoredImageFile.optional(),
  original: StoredImageFile.optional(),
  sent: z.boolean(),
  withheld: z.string().min(1).nullable(),
});

export type StoredAttachment = z.infer<typeof StoredAttachment>;

// Attachments no message has named that a session keeps; a new one past it removes the oldest. Four messages' worth.
export const UNSENT_UPLOAD_LIMIT = 4 * ATTACHMENT_LIMITS.perMessage;

export type AttachmentFile = 'model' | 'original';

/** An image as the model gets it: its bytes in base64, or the note that stands in for one it would refuse. */
export type ModelImage = { data: string; mimeType: MediaType } | { note: string };
type Upload = { mediaType: MediaType; bytes: Uint8Array };

/** What an upload answers: the file under the ID, and whether this upload made it. */
type Stored = { mediaType: MediaType; bytes: number; created: boolean };

const FILES = ['model', 'original'] as const satisfies readonly AttachmentFile[];

/** The folder under DATA_DIR that holds every session's attachments, one folder each. */
export const attachmentsRoot = (dataDir: string) => join(dataDir, 'attachments');

export class Attachments {
  private readonly db: StateDb;
  private readonly sessionId: string;
  private readonly folder: string;

  /** `sessionId` and every attachment ID must be checked UUIDs: they name files. */
  constructor(db: StateDb, dataDir: string, sessionId: string) {
    this.db = db;
    this.sessionId = sessionId;
    this.folder = join(attachmentsRoot(dataDir), sessionId);
  }

  private path(id: string, file: AttachmentFile) {
    return join(this.folder, `${id}.${file}`);
  }

  get(id: string): StoredAttachment | undefined {
    return this.db.record(
      StoredAttachment,
      'SELECT record FROM attachments WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
  }

  /** Writes the row. `unsent` puts it last among the uploads no message has named; without it, a message has. */
  private put(id: string, attachment: StoredAttachment, unsent: boolean) {
    this.db.sql
      .query(
        `INSERT INTO attachments (session_id, id, record, unsent_order)
         VALUES ($session, $id, $record, iif($unsent,
           (SELECT coalesce(max(unsent_order), 0) + 1 FROM attachments WHERE session_id = $session), NULL))
         ON CONFLICT (session_id, id) DO UPDATE SET record = excluded.record, unsent_order = excluded.unsent_order`,
      )
      .run({ session: this.sessionId, id, record: encode(StoredAttachment, attachment), unsent });
  }

  /** Removes the oldest unsent uploads past the bound, and returns their IDs, whose files are then no longer needed. */
  private evict(): string[] {
    return this.db.sql
      .query<{ id: string }, [string, string, number]>(
        `DELETE FROM attachments WHERE session_id = ? AND id IN (
           SELECT id FROM attachments WHERE session_id = ? AND unsent_order IS NOT NULL
           ORDER BY unsent_order DESC LIMIT -1 OFFSET ?)
         RETURNING id`,
      )
      .all(this.sessionId, this.sessionId, UNSENT_UPLOAD_LIMIT)
      .map(({ id }) => id);
  }

  /** Deletes evicted attachments' files. One a crash leaves behind has no row, and goes with the session's folder. */
  private async deleteFiles(ids: readonly string[]) {
    await Promise.all(ids.flatMap((id) => FILES.map((file) => rm(this.path(id, file), { force: true }))));
  }

  /**
   * Writes the bytes to disk and names them in the attachment's row, which starts as `fresh` when the ID has none; or
   * finds the file already under the ID. The file gets its final name inside the transaction, so a row never names a
   * file that isn't there in full.
   */
  private async save(
    id: string,
    file: AttachmentFile,
    { mediaType, bytes }: Upload,
    fresh: Pick<StoredAttachment, 'sent' | 'withheld'>,
  ) {
    const stored = { mediaType, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const written = join(this.folder, `${crypto.randomUUID()}.partial`);
    await mkdir(this.folder, { recursive: true, mode: 0o700 });

    try {
      const handle = await open(written, 'wx', 0o600);

      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }

      const { existing, evicted } = this.db.transaction(() => {
        const saved = this.get(id);
        const existing = saved?.[file];

        if (existing) return { existing, evicted: [] };

        // Without `put`, which would make an old upload the newest.
        if (saved)
          this.db.sql
            .query('UPDATE attachments SET record = ? WHERE session_id = ? AND id = ?')
            .run(encode(StoredAttachment, { ...saved, [file]: stored }), this.sessionId, id);
        else this.put(id, { ...fresh, [file]: stored }, !fresh.sent);

        renameSync(written, this.path(id, file));

        return { existing, evicted: this.evict() };
      });

      await this.deleteFiles(evicted);

      return { existing, stored };
    } finally {
      await rm(written, { force: true });
    }
  }

  /**
   * Stores one file of an upload the route has checked, or answers a retry: the same type and bytes under the ID are
   * the same upload, others a conflict. A new attachment past UNSENT_UPLOAD_LIMIT removes the oldest unsent one with
   * its files, so an abandoned draft never blocks a new upload.
   */
  async upload(id: string, file: AttachmentFile, upload: Upload): Promise<Result<Stored>> {
    const { existing, stored } = await this.save(id, file, upload, { sent: false, withheld: null });
    const found = existing ?? stored;

    if (found.sha256 !== stored.sha256 || found.mediaType !== stored.mediaType) return failure('operation_conflict');

    return success({ mediaType: found.mediaType, bytes: found.bytes, created: !existing });
  }

  /**
   * Stores an image a tool returned as an attachment of its own, and returns its ID. No upload bound applies: it is
   * sent from the start.
   */
  async addToolImage(image: Upload): Promise<string> {
    const id = crypto.randomUUID();
    await this.save(id, 'model', image, { sent: true, withheld: await withheldNote(image.bytes, image.mediaType) });

    return id;
  }

  /** A stored file's path and type. */
  file(id: string, file: AttachmentFile): Result<{ path: string; mediaType: MediaType }> {
    const stored = this.get(id)?.[file];

    return stored
      ? success({ path: this.path(id, file), mediaType: stored.mediaType })
      : failure('attachment_not_found');
  }

  /**
   * Marks the attachments a message names as sent, so they are never evicted: every later model request shows them
   * again. `marked` lists the ones this call marked, for `unmarkSent`. Undefined, with nothing marked, when one is not
   * this session's or has no model copy.
   */
  markSent(ids: readonly string[]): { images: { id: string; mediaType: MediaType }[]; marked: string[] } | undefined {
    return this.db.transaction(() => {
      const found = ids.map((id) => ({ id, saved: this.get(id) }));
      const images: { id: string; mediaType: MediaType }[] = [];

      for (const { id, saved } of found) {
        if (!saved?.model) return undefined;
        images.push({ id, mediaType: saved.model.mediaType });
      }

      const marked: string[] = [];

      for (const { id, saved } of found) {
        if (!saved || saved.sent) continue;
        this.put(id, { ...saved, sent: true }, false);
        marked.push(id);
      }

      return { images, marked };
    });
  }

  /**
   * Undoes `markSent` for a message Pi refused: the attachments it marked go back to the unsent uploads, as the newest.
   * No other message names them, since they were unsent until this one. Uploads that arrived meanwhile may push the
   * oldest past the bound.
   */
  async unmarkSent(marked: readonly string[]): Promise<void> {
    if (marked.length === 0) return;

    const evicted = this.db.transaction(() => {
      for (const id of marked) {
        const saved = this.get(id);

        if (saved?.sent) this.put(id, { ...saved, sent: false }, true);
      }

      return this.evict();
    });

    await this.deleteFiles(evicted);
  }

  /** What the model gets for an attachment the transcript names. Its bytes are read for each request and never kept. */
  async modelImage(id: string): Promise<ModelImage> {
    const saved = this.get(id);

    if (saved?.withheld) return { note: saved.withheld };

    try {
      if (saved?.model)
        return { data: await readFile(this.path(id, 'model'), 'base64'), mimeType: saved.model.mediaType };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    // Every request carries the chat's images, so one lost file must not end every later run.
    return { note: 'This image is no longer available.' };
  }

  /** Deletes every file of the session. Its rows go with the session's own. */
  async removeAll(): Promise<void> {
    await rm(this.folder, { recursive: true, force: true });
  }
}

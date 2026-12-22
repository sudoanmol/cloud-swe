/**
 * Path: server/src/attachments.ts
 * Used by: server/src/sessions/{attachment-routes,host,image-refs,messages,models,registry,tool-images}.ts.
 * Purpose: A session's image attachments: up to two files each on local disk (the model copy and the optional original), the row that describes them, the bound on uploads no message has named, and each image as the model gets it.
 */

import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { StoredAttachment, type StoredImageFile, UNSENT_UPLOAD_LIMIT } from '@cloud-swe/protocol/storage';

import { decode, encode, type StateDb } from './db/state.ts';
import { failure, type Result, success } from './errors.ts';
import { type MediaType, withheldNote } from './image-size.ts';

export type AttachmentFile = 'model' | 'original';

/** An image as the model gets it: its bytes in base64, or the note that stands in for one it would refuse. */
export type ModelImage = { data: string; mimeType: MediaType } | { note: string };

type Upload = { mediaType: MediaType; bytes: Uint8Array };

/** What an upload answers: the file under the ID, and whether this upload made it. */
type Stored = { mediaType: MediaType; bytes: number; created: boolean };

/** What storing an upload found: the file already under the ID, the one just written, and attachments pushed out. */
type Recorded = { existing: StoredImageFile | undefined; stored: StoredImageFile; evicted: string[] };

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
    const row = this.db.sql
      .query<{ record: string }, [string, string]>('SELECT record FROM attachments WHERE session_id = ? AND id = ?')
      .get(this.sessionId, id);

    return row ? decode(StoredAttachment, row.record) : undefined;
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
   * Writes the bytes to disk, then runs `record` in one transaction, which returns whether the file is kept. The file
   * gets its final name inside that transaction, so a row never names a file that isn't there in full.
   */
  private async save<T>(
    id: string,
    file: AttachmentFile,
    { mediaType, bytes }: Upload,
    record: (stored: StoredImageFile) => { kept: boolean; value: T },
  ): Promise<T> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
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

      return this.db.transaction(() => {
        const { kept, value } = record({ mediaType, bytes: bytes.length, sha256 });

        if (kept) renameSync(written, this.path(id, file));

        return { value };
      }).value;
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
    const { existing, stored, evicted } = await this.save<Recorded>(id, file, upload, (stored) => {
      const saved = this.get(id);
      const existing = saved?.[file];

      if (existing) return { kept: false, value: { existing, stored, evicted: [] } };
      const attachment = { sent: false, withheld: null, ...saved, [file]: stored };

      if (saved) {
        this.db.sql
          .query('UPDATE attachments SET record = ? WHERE session_id = ? AND id = ?')
          .run(encode(StoredAttachment, attachment), this.sessionId, id);

        return { kept: true, value: { existing, stored, evicted: [] } };
      }

      this.put(id, attachment, true);

      return { kept: true, value: { existing, stored, evicted: this.evict() } };
    });

    await this.deleteFiles(evicted);
    const found = existing ?? stored;

    if (found.sha256 !== stored.sha256 || found.mediaType !== stored.mediaType) return failure('operation_conflict');

    return success({ mediaType: found.mediaType, bytes: found.bytes, created: !existing });
  }

  /**
   * Stores an image a tool returned as an attachment of its own, and returns its ID. No upload bound applies: it is
   * sent from the start.
   */
  async addToolImage({ mediaType, bytes }: Upload): Promise<string> {
    const id = crypto.randomUUID();

    return this.save(id, 'model', { mediaType, bytes }, (model) => {
      this.put(id, { model, sent: true, withheld: withheldNote(bytes, mediaType) }, false);

      return { kept: true, value: id };
    });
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

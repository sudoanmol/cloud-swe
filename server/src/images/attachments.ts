import { linkSync, mkdirSync, rmSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Attachment } from '@cloud-swe/protocol/attachments';
import { z } from 'zod';

import { encode, type StateDb } from '../db/state.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import type { ImageCopy } from './model-copy.ts';
import { ATTACHMENT_FILES, type AttachmentFile, attachmentOf, StoredFile, Uploads } from './uploads.ts';

// A file of a chat, which stays as long as the chat: every later model request shows its images again. `name` is null for
// what a tool left: an image, which has no `original`, or a page, which has nothing else. `withheld` is the note the model gets in place of an image that it
// can't be shown.
const ChatAttachment = z.object({
  name: z.string().nullable(),
  model: StoredFile.optional(),
  original: StoredFile.optional(),
  withheld: z.string().min(1).nullable(),
});

type ChatAttachment = z.infer<typeof ChatAttachment>;

const PAGE_TYPE = 'text/html';

/** An image as the model gets it: its bytes in base64, or the note that stands in for one it can't be shown. */
export type ModelImage = { data: string; mimeType: string } | { note: string };

/** The folder under DATA_DIR that holds every session's attachments, one folder each. */
export const attachmentsRoot = (dataDir: string) => join(dataDir, 'attachments');

/** One session's attachments: the files the person sent it, and the images and pages its tools made. */
export class Attachments {
  private readonly db: StateDb;
  private readonly sessionId: string;
  private readonly folder: string;
  private readonly uploads: Uploads;

  /** `sessionId` and every attachment ID must be checked UUIDs: they name files. */
  constructor(db: StateDb, dataDir: string, sessionId: string) {
    this.db = db;
    this.sessionId = sessionId;
    this.folder = join(attachmentsRoot(dataDir), sessionId);
    this.uploads = new Uploads(db, dataDir);
  }

  private path(id: string, file: AttachmentFile) {
    return join(this.folder, `${id}.${file}`);
  }

  private get(id: string): ChatAttachment | undefined {
    return this.db.record(
      ChatAttachment,
      'SELECT record FROM attachments WHERE session_id = ? AND id = ?',
      this.sessionId,
      id,
    );
  }

  private put(id: string, attachment: ChatAttachment) {
    this.db.sql
      .query('INSERT INTO attachments (session_id, id, record) VALUES (?, ?, ?)')
      .run(this.sessionId, id, encode(ChatAttachment, attachment));
  }

  /** How much the images take that the chat's model is shown. */
  bytes(): number {
    return (
      this.db.sql
        .query<{ bytes: number }, [string]>(
          "SELECT coalesce(sum(record ->> '$.model.bytes'), 0) AS bytes FROM attachments WHERE session_id = ?",
        )
        .get(this.sessionId)?.bytes ?? 0
    );
  }

  /**
   * Makes the uploads a message names the chat's own, inside the write that admits the message, and returns them in its
   * order. One that is the chat's already, from a message that a stop gave back, stays as it is. Undefined, with nothing
   * changed, when one is neither. Call `taken` once the write is done.
   */
  take(ids: readonly string[]): Attachment[] | undefined {
    const found = ids.map((id) => ({ id, own: this.sent(id), upload: this.uploads.get(id) }));
    if (found.some(({ id, own, upload }) => !own && !(upload && this.uploads.isThere(id, upload)))) return undefined;
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });

    return found.flatMap(({ id, own, upload }) => {
      if (own || !upload) return own ?? [];
      const { name, original, model } = upload;

      for (const file of ATTACHMENT_FILES) {
        if (!upload[file]) continue;
        // A write that was undone may have left one here.
        rmSync(this.path(id, file), { force: true });
        linkSync(this.uploads.path(id, file), this.path(id, file));
      }

      this.put(id, { name, original, ...(model && { model }), withheld: null });
      this.uploads.forget(id);

      return attachmentOf(id, upload);
    });
  }

  /** Deletes the files of uploads that `take` took, which the chat has under names of its own by now. */
  taken(ids: readonly string[]) {
    for (const id of ids) if (!this.uploads.get(id)) this.uploads.removeFiles(id);
  }

  /** A file the person sent before, as its message has it. */
  private sent(id: string): Attachment | undefined {
    const saved = this.get(id);
    const original = saved?.original ?? saved?.model;

    return saved?.name && original
      ? attachmentOf(id, { name: saved.name, original, model: saved.model ?? null })
      : undefined;
  }

  /** Writes a file of the chat in full, and its row after it, so a row never names one that isn't there. */
  private async store(id: string, file: AttachmentFile, bytes: Uint8Array, attachment: ChatAttachment) {
    const path = this.path(id, file);
    const partial = `${path}.${crypto.randomUUID()}.partial`;
    await mkdir(this.folder, { recursive: true, mode: 0o700 });

    try {
      const handle = await open(partial, 'wx', 0o600);

      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }

      await rename(partial, path);
      this.put(id, attachment);
    } catch (error) {
      await Promise.all([path, partial].map((left) => rm(left, { force: true })));
      throw error;
    }
  }

  /** Stores an image a tool returned as an attachment of its own, and returns its ID. */
  async addToolImage({ mediaType, bytes }: ImageCopy, withheld: string | null): Promise<string> {
    const id = crypto.randomUUID();
    await this.store(id, 'model', bytes, { name: null, model: { mediaType, bytes: bytes.length }, withheld });

    return id;
  }

  /** Stores a page the agent shows. One that is there already, from before a restart, stays as it is. */
  async addPage(id: string, html: Uint8Array): Promise<void> {
    if (this.get(id)) return;
    await this.store(id, 'original', html, {
      name: null,
      original: { mediaType: PAGE_TYPE, bytes: html.length },
      withheld: null,
    });
  }

  /** Where a page is stored, if the chat has one under the ID. What the person sent is none, whatever its type. */
  page(id: string): string | undefined {
    const saved = this.get(id);

    return saved?.name === null && saved.original?.mediaType === PAGE_TYPE ? this.path(id, 'original') : undefined;
  }

  /** Whether the chat has an image under the ID. */
  hasImage(id: string): boolean {
    return this.get(id)?.model !== undefined;
  }

  /** A stored file's path, name and type. An image whose original isn't kept is its own. */
  file(
    id: string,
    file: AttachmentFile,
  ): Result<{ path: string; name: string | null; mediaType: string; isImage: boolean }> {
    const saved = this.get(id);
    const kept = file === 'original' && !saved?.original ? 'model' : file;
    const stored = saved?.[kept];

    return saved && stored
      ? success({
          path: this.path(id, kept),
          name: saved.name,
          mediaType: stored.mediaType,
          isImage: saved.model !== undefined,
        })
      : failure('attachment_not_found');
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

  /** How many characters `modelImage` gives for an attachment, without reading its file. */
  modelLength(id: string): number {
    const saved = this.get(id);

    return saved?.model && !saved.withheld ? Math.ceil(saved.model.bytes / 3) * 4 : 0;
  }

  /** Deletes every file of the session. Its rows go with the session's own. */
  async removeAll(): Promise<void> {
    await rm(this.folder, { recursive: true, force: true });
  }
}

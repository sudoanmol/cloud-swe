import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { Attachment, ATTACHMENT_LIMITS } from '@cloud-swe/protocol/attachments';
import { z } from 'zod';

import { encode, type StateDb } from '../db/state.ts';
import { oneAtATime } from '../lib/concurrency.ts';
import { failure, refusal, type Result, success } from '../lib/errors.ts';
import { imageType, modelCopy } from './model-copy.ts';

/** One file on disk, whose name comes from the attachment's ID. */
export const StoredFile = z.object({ mediaType: z.string(), bytes: z.int().positive() });

// A file the person attached that no message names yet. `sha256` tells a retry's bytes from other bytes. `model` is the
// copy that the model sees, which only an image has; it is the same file when nothing had to change.
const Upload = z.object({
  name: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  original: StoredFile,
  model: StoredFile.nullable(),
});

export type Upload = z.infer<typeof Upload>;

/** How long an upload waits for its message, and how much all that wait may take together. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const WAITING_BYTES = 2_000_000_000;
/** One after another, because each holds its whole image in memory. */
const inTurn = oneAtATime();
const FALLBACK_TYPE = 'application/octet-stream';

export type AttachmentFile = 'model' | 'original';

export const ATTACHMENT_FILES = ['model', 'original'] as const satisfies readonly AttachmentFile[];

export const attachmentOf = (id: string, { name, original, model }: Omit<Upload, 'sha256'>): Attachment =>
  Attachment.parse({ id, kind: model ? 'image' : 'file', name, ...original });

/** Writes the whole body to a new file at `path` as it arrives, and returns what it was. Never holds more of it than one piece. */
async function receive(body: AsyncIterable<Uint8Array>, path: string) {
  await using file = await open(path, 'wx', 0o600);
  const hash = createHash('sha256');
  let bytes = 0;

  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > ATTACHMENT_LIMITS.fileBytes) throw refusal('attachment_too_large');
    hash.update(chunk);
    await file.writeFile(chunk);
  }

  await file.sync();

  return { bytes, sha256: hash.digest('hex') };
}

/**
 * The files the person attached and hasn't sent. They belong to no chat, because a new chat isn't there yet when its
 * first file is attached. A message takes them over (attachments.ts).
 */
export class Uploads {
  private readonly db: StateDb;
  private readonly folder: string;

  constructor(db: StateDb, dataDir: string) {
    this.db = db;
    this.folder = join(dataDir, 'uploads');
  }

  /** `id` must be a checked UUID: it names a file. */
  path(id: string, file: AttachmentFile) {
    return join(this.folder, `${id}.${file}`);
  }

  get(id: string): Upload | undefined {
    return this.db.record(Upload, 'SELECT record FROM uploads WHERE id = ?', id);
  }

  /**
   * Stores a file, or answers a retry: the same bytes and name under the ID are the same upload, others a conflict. The
   * files get their final names inside the transaction, so a row never names one that isn't there in full.
   */
  async add(
    id: string,
    { name, mediaType, body }: { name: string; mediaType: string | undefined; body: AsyncIterable<Uint8Array> },
  ): Promise<Result<{ attachment: Attachment; created: boolean }>> {
    const written = join(this.folder, `${crypto.randomUUID()}.partial`);
    const copied = `${written}-model`;
    await mkdir(this.folder, { recursive: true, mode: 0o700 });

    try {
      const { bytes, sha256 } = await receive(body, written);

      if (bytes === 0) return failure('invalid_request');
      const image = await inTurn('copy', () => this.writeModelCopy(written, copied));

      const upload: Upload = {
        name,
        sha256,
        original: { bytes, mediaType: image?.type ?? typeNamed(mediaType) },
        model: image?.model ?? null,
      };

      let dropped: string[] = [];

      const stored = this.db.transaction((): Result<{ attachment: Attachment; created: boolean }> => {
        const saved = this.get(id);

        if (saved) {
          const isSame = saved.sha256 === sha256 && saved.name === name;

          return isSame
            ? success({ attachment: attachmentOf(id, saved), created: false })
            : failure('operation_conflict');
        }

        const copyBytes = image && image.model.bytes !== bytes ? image.model.bytes : 0;
        dropped = this.makeRoom(bytes + copyBytes);
        this.db.sql
          .query('INSERT INTO uploads (id, record, created_at) VALUES (?, ?, ?)')
          .run(id, encode(Upload, upload), Date.now());
        if (image) renameSync(copied, this.path(id, 'model'));
        renameSync(written, this.path(id, 'original'));

        return success({ attachment: attachmentOf(id, upload), created: true });
      });

      for (const old of dropped) this.removeFiles(old);

      return stored;
    } finally {
      await Promise.all([written, copied].map((path) => rm(path, { force: true })));
    }
  }

  /** Makes the copy of an image that the model sees, beside it. Undefined for any other file. */
  private async writeModelCopy(written: string, copied: string) {
    const start = Buffer.from(await Bun.file(written).slice(0, 16).arrayBuffer());
    const type = imageType(start);
    if (!type) return undefined;
    const whole = await readFile(written);
    const copy = await modelCopy(whole);
    if (!copy) return undefined;

    if (copy.bytes === whole) linkSync(written, copied);
    else {
      const handle = await open(copied, 'wx', 0o600);

      try {
        await handle.writeFile(copy.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }

    return { type, model: { mediaType: copy.mediaType, bytes: copy.bytes.length } };
  }

  /** Drops the oldest uploads that `bytes` more have no room beside, and returns their IDs, whose files go next. */
  private makeRoom(bytes: number): string[] {
    const rows = this.db.sql
      .query<{ id: string; bytes: number }, []>(
        // A copy of the same size is the same file, under another name.
        `SELECT id, record ->> '$.original.bytes' +
           coalesce(nullif(record ->> '$.model.bytes', record ->> '$.original.bytes'), 0) AS bytes
         FROM uploads ORDER BY created_at DESC`,
      )
      .all();

    let used = bytes;

    const dropped = rows.filter((row) => (used += row.bytes) > WAITING_BYTES).map(({ id }) => id);
    for (const id of dropped) this.forget(id);

    return dropped;
  }

  /** Whether all its files are on disk. */
  isThere(id: string, upload: Upload | undefined): boolean {
    return upload !== undefined && ATTACHMENT_FILES.every((file) => !upload[file] || existsSync(this.path(id, file)));
  }

  /** Deletes an upload's row. */
  forget(id: string) {
    this.db.sql.query('DELETE FROM uploads WHERE id = ?').run(id);
  }

  /** Drops an upload, if it is there. */
  remove(id: string) {
    this.forget(id);
    this.removeFiles(id);
  }

  /** Deletes the files of an upload that has no row any more. */
  removeFiles(id: string) {
    for (const file of ATTACHMENT_FILES) rmSync(this.path(id, file), { force: true });
  }

  /** Drops the uploads whose message never came. */
  sweep(now = Date.now()) {
    const old = this.db.sql.query<{ id: string }, [number]>('SELECT id FROM uploads WHERE created_at < ?');
    for (const { id } of old.all(now - KEEP_MS)) this.remove(id);
  }

  /**
   * At the start, before the first request: deletes the files that no row names, which a crash left behind, and the rows
   * whose file is gone, as after a restore: a backup has no uploads.
   */
  removeLeftovers() {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });

    for (const file of readdirSync(this.folder)) {
      const id = file.slice(0, file.indexOf('.'));
      if (file.includes('.partial') || !this.get(id)) rmSync(join(this.folder, file), { force: true });
    }

    for (const { id } of this.db.sql.query<{ id: string }, []>('SELECT id FROM uploads').all())
      if (!this.isThere(id, this.get(id))) this.remove(id);
  }
}

/** The type a client says a file has, without its parameters. What can't be one is read as plain bytes. */
function typeNamed(mediaType: string | undefined): string {
  const type = mediaType?.split(';')[0]?.trim().toLowerCase();
  const found = Attachment.shape.mediaType.safeParse(type);

  return found.success ? found.data : FALLBACK_TYPE;
}

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryFs } from './memory-fs.ts';

describe('MemoryFs', () => {
  test('keeps attachment files in memory without touching real disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cloud-swe-memfs-'));

    try {
      const mem = new MemoryFs(root);
      const promises = mem.promises as {
        mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
        open: (
          path: string,
          flags?: string,
        ) => Promise<{
          writeFile: (data: string | Uint8Array) => Promise<void>;
          sync: () => Promise<void>;
          close: () => Promise<void>;
        }>;
        rename: (from: string, to: string) => Promise<void>;
        readFile: (path: string, encoding?: BufferEncoding) => Promise<Buffer | string>;
        rm: (path: string, opts?: { recursive?: boolean; force?: boolean }) => Promise<void>;
      };
      const sync = mem.sync as {
        existsSync: (path: string) => boolean;
        readdirSync: (path: string) => string[];
        linkSync: (from: string, to: string) => void;
      };

      const folder = join(root, '0', 'attachments', 'chat-1');
      const partial = join(folder, 'page.partial');
      const finalPath = join(folder, 'page.original');
      const linked = join(folder, 'page.copy');

      await promises.mkdir(folder, { recursive: true });
      const handle = await promises.open(partial, 'wx');
      await handle.writeFile('<p>hello</p>');
      await handle.sync();
      await handle.close();
      await promises.rename(partial, finalPath);
      sync.linkSync(finalPath, linked);

      expect(sync.existsSync(finalPath)).toBe(true);
      expect(sync.readdirSync(folder)).toEqual(['page.copy', 'page.original']);
      expect(await promises.readFile(finalPath, 'utf8')).toBe('<p>hello</p>');
      expect(existsSync(join(root, '0', 'attachments'))).toBe(false);

      await promises.rm(folder, { recursive: true, force: true });
      expect(sync.existsSync(finalPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed on unimplemented async I/O and path escapes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cloud-swe-memfs-'));

    try {
      const mem = new MemoryFs(root);
      const promises = mem.promises as {
        mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
        open: (path: string, flags?: string) => Promise<object>;
      };

      expect(() => Reflect.get(mem.promises, 'writeFile')).toThrow(/Untracked I\/O/);
      expect(() => Reflect.get(mem.promises, 'stat')).toThrow(/Untracked I\/O/);
      expect(() => Reflect.get(mem.sync, 'readFile')).toThrow(/Untracked I\/O/);

      const folder = join(root, '0', 'attachments');
      await promises.mkdir(folder, { recursive: true });
      const handle = await promises.open(join(folder, 'a'), 'wx');
      expect(() => Reflect.get(handle, 'datasync')).toThrow(/Untracked I\/O/);
      expect(() => Reflect.get(handle, 'truncate')).toThrow(/Untracked I\/O/);

      await expect(promises.mkdir(join(tmpdir(), 'escape'), { recursive: true })).rejects.toThrow(
        /escapes the virtual data folder/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

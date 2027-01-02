// In-memory filesystem for the random test. Every async file operation resolves in a microtask with zero OS I/O or
// `fsync`, and every unimplemented method throws immediately so untracked real I/O cannot sneak past the fake clock.

import { Buffer } from 'node:buffer';
import * as realFs from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

const INTEROP = new Set<PropertyKey>(['default', '__esModule', 'then', Symbol.toStringTag]);

const enoent = (path: string) =>
  Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' });

const eexist = (path: string) => Object.assign(new Error(`EEXIST: file already exists, '${path}'`), { code: 'EEXIST' });

const toBytes = (data: string | Uint8Array | ArrayBufferView): Uint8Array => {
  if (typeof data === 'string') return new Uint8Array(Buffer.from(data));
  if (data instanceof Uint8Array) return new Uint8Array(data);

  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
};

const encodingOf = (options?: BufferEncoding | { encoding?: BufferEncoding | null } | null) =>
  typeof options === 'string' ? options : (options?.encoding ?? undefined);

const decodeBytes = (bytes: Uint8Array, encoding?: BufferEncoding) =>
  encoding ? Buffer.from(bytes).toString(encoding) : Buffer.from(bytes);

const failClosed = <T extends object>(target: T, label: string): T =>
  new Proxy(target, {
    get(object, prop, receiver) {
      if (Reflect.has(object, prop) || INTEROP.has(prop) || typeof prop === 'symbol')
        return Reflect.get(object, prop, receiver);

      throw new Error(`Untracked I/O in random test: ${label}.${String(prop)} is not allowed`);
    },
  });

/** Virtual filesystem scoped to one `World`'s temp root. Only `DATA_DIR` and `state.db`/`lock` touch real disk. */
export class MemoryFs {
  readonly #root: string;
  readonly #files = new Map<string, Uint8Array>();
  readonly #dirs = new Set<string>();
  readonly promises: object;
  readonly sync: object;

  constructor(root: string) {
    this.#root = resolve(root);
    this.#dirs.add(this.#root);
    this.promises = this.#buildPromises();
    this.sync = this.#buildSync();
  }

  #normalize(input: unknown) {
    return resolve(String(input));
  }

  #isUnderRoot(path: string) {
    return path === this.#root || path.startsWith(this.#root + sep);
  }

  #isVirtual(path: string) {
    if (!path.startsWith(this.#root + sep)) return false;
    const parts = relative(this.#root, path).split(sep);
    if (parts.length <= 1) return false;
    if (parts.length === 2 && (parts[1] === 'lock' || parts[1]?.startsWith('state.db'))) return false;

    return true;
  }

  #requireVirtual(path: string, op: string) {
    if (!this.#isVirtual(path))
      throw new Error(`Untracked I/O in random test: ${op}('${path}') escapes the virtual data folder`);
  }

  #ensureDir(path: string, recursive: boolean) {
    if (this.#files.has(path)) throw eexist(path);
    if (this.#dirs.has(path)) return;
    const parent = dirname(path);

    if (recursive) {
      const chain: string[] = [];

      for (let at = path; this.#isVirtual(at) && !this.#dirs.has(at); at = dirname(at)) {
        if (this.#files.has(at)) throw eexist(at);
        chain.push(at);
      }

      for (const dir of chain.toReversed()) this.#dirs.add(dir);

      return;
    }

    if (this.#isVirtual(parent) && !this.#dirs.has(parent)) throw enoent(path);
    this.#dirs.add(path);
  }

  #remove(path: string, options?: { recursive?: boolean; force?: boolean }) {
    const isFile = this.#files.has(path);
    const isDir = this.#dirs.has(path);

    if (!isFile && !isDir) {
      if (options?.force) return;
      throw enoent(path);
    }

    if (isFile) {
      this.#files.delete(path);

      return;
    }

    const prefix = path + sep;

    if (!options?.recursive) {
      for (const key of this.#files.keys()) if (key.startsWith(prefix)) throw new Error(`ENOTEMPTY: '${path}'`);
      for (const key of this.#dirs) if (key.startsWith(prefix)) throw new Error(`ENOTEMPTY: '${path}'`);
    }

    this.#dirs.delete(path);
    for (const key of this.#files.keys()) if (key.startsWith(prefix)) this.#files.delete(key);
    for (const key of this.#dirs) if (key.startsWith(prefix)) this.#dirs.delete(key);
  }

  #children(dir: string) {
    if (!this.#dirs.has(dir)) throw enoent(dir);
    const prefix = dir + sep;
    const found = new Set<string>();

    for (const path of [...this.#files.keys(), ...this.#dirs]) {
      if (!path.startsWith(prefix)) continue;
      const name = path.slice(prefix.length).split(sep)[0];
      if (name) found.add(name);
    }

    return [...found].toSorted();
  }

  #openHandle(path: string, flags?: string | number) {
    this.#requireVirtual(path, 'fs/promises.open');
    const parent = dirname(path);
    if (this.#isVirtual(parent) && !this.#dirs.has(parent)) throw enoent(path);
    if (String(flags ?? 'r').includes('x') && this.#files.has(path)) throw eexist(path);
    if (!this.#files.has(path)) this.#files.set(path, new Uint8Array());
    let closed = false;

    const handle = {
      writeFile: async (data: string | Uint8Array | ArrayBufferView) => {
        if (closed) throw new Error(`FileHandle already closed: ${path}`);
        const prev = this.#files.get(path) ?? new Uint8Array();
        const chunk = toBytes(data);
        const next = new Uint8Array(prev.length + chunk.length);
        next.set(prev, 0);
        next.set(chunk, prev.length);
        this.#files.set(path, next);
      },
      sync: async () => undefined,
      close: async () => {
        closed = true;
      },
      [Symbol.asyncDispose]: async () => {
        closed = true;
      },
    };

    return failClosed(handle, 'FileHandle');
  }

  #buildPromises() {
    const api = {
      constants: realFs.constants,
      mkdir: async (input: unknown, options?: { recursive?: boolean }) => {
        const path = this.#normalize(input);
        this.#requireVirtual(path, 'fs/promises.mkdir');
        this.#ensureDir(path, Boolean(options?.recursive));
      },
      open: async (input: unknown, flags?: string | number) => this.#openHandle(this.#normalize(input), flags),
      readFile: async (input: unknown, options?: BufferEncoding | { encoding?: BufferEncoding | null } | null) => {
        const path = this.#normalize(input);
        this.#requireVirtual(path, 'fs/promises.readFile');
        const bytes = this.#files.get(path);
        if (!bytes) throw enoent(path);

        return decodeBytes(bytes, encodingOf(options));
      },
      rename: async (fromInput: unknown, toInput: unknown) => {
        const from = this.#normalize(fromInput);
        const to = this.#normalize(toInput);
        this.#requireVirtual(from, 'fs/promises.rename');
        this.#requireVirtual(to, 'fs/promises.rename');
        const bytes = this.#files.get(from);
        if (!bytes) throw enoent(from);
        this.#files.delete(from);
        this.#files.set(to, bytes);
      },
      rm: async (input: unknown, options?: { recursive?: boolean; force?: boolean }) => {
        const path = this.#normalize(input);
        this.#requireVirtual(path, 'fs/promises.rm');
        this.#remove(path, options);
      },
    };

    return failClosed(api, 'fs/promises');
  }

  #buildSync() {
    const api = {
      constants: realFs.constants,
      promises: this.promises,
      existsSync: (input: unknown) => {
        const path = this.#normalize(input);
        if (this.#isVirtual(path)) return this.#files.has(path) || this.#dirs.has(path);

        return realFs.existsSync(path);
      },
      mkdirSync: (input: unknown, options?: realFs.MakeDirectoryOptions | realFs.Mode | null) => {
        const path = this.#normalize(input);
        if (this.#isVirtual(path)) {
          this.#ensureDir(path, typeof options === 'object' && options !== null ? Boolean(options.recursive) : false);

          return undefined;
        }

        if (!this.#isUnderRoot(path)) throw new Error(`Untracked write in random test: fs.mkdirSync('${path}')`);

        return realFs.mkdirSync(path, options);
      },
      readdirSync: (input: unknown, options?: Parameters<typeof realFs.readdirSync>[1]) => {
        const path = this.#normalize(input);
        if (this.#isVirtual(path)) return this.#children(path);

        return options === undefined ? realFs.readdirSync(path) : realFs.readdirSync(path, options);
      },
      readFileSync: (input: unknown, options?: BufferEncoding | { encoding?: BufferEncoding | null } | null) => {
        const path = this.#normalize(input);

        if (this.#isVirtual(path)) {
          const bytes = this.#files.get(path);
          if (!bytes) throw enoent(path);

          return decodeBytes(bytes, encodingOf(options));
        }

        return realFs.readFileSync(path, options as Parameters<typeof realFs.readFileSync>[1]);
      },
      statSync: (input: unknown, options?: { throwIfNoEntry?: boolean }) => {
        const path = this.#normalize(input);

        if (this.#isVirtual(path)) {
          const bytes = this.#files.get(path);
          const isDir = this.#dirs.has(path);

          if (!bytes && !isDir) {
            if (options?.throwIfNoEntry === false) return undefined;
            throw enoent(path);
          }

          return { isFile: () => bytes !== undefined, isDirectory: () => isDir, size: bytes?.length ?? 0 };
        }

        return realFs.statSync(path, options as Parameters<typeof realFs.statSync>[1]);
      },
      linkSync: (fromInput: unknown, toInput: unknown) => {
        const from = this.#normalize(fromInput);
        const to = this.#normalize(toInput);
        this.#requireVirtual(from, 'fs.linkSync');
        this.#requireVirtual(to, 'fs.linkSync');
        const bytes = this.#files.get(from);
        if (!bytes) throw enoent(from);
        if (this.#files.has(to)) throw eexist(to);
        this.#files.set(to, new Uint8Array(bytes));
      },
      renameSync: (fromInput: unknown, toInput: unknown) => {
        const from = this.#normalize(fromInput);
        const to = this.#normalize(toInput);
        this.#requireVirtual(from, 'fs.renameSync');
        this.#requireVirtual(to, 'fs.renameSync');
        const bytes = this.#files.get(from);
        if (!bytes) throw enoent(from);
        this.#files.delete(from);
        this.#files.set(to, bytes);
      },
      rmSync: (input: unknown, options?: { recursive?: boolean; force?: boolean }) => {
        const path = this.#normalize(input);
        this.#requireVirtual(path, 'fs.rmSync');
        this.#remove(path, options);
      },
    };

    return failClosed(api, 'fs');
  }
}

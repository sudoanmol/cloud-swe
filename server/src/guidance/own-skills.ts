import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import type { Skill } from '../harness/session-store.ts';
import { oneAtATime } from '../lib/concurrency.ts';
import { quote } from '../lib/text.ts';
import { platformPath, type Sandbox } from '../sandboxes/index.ts';
import { MAX_FILE_BYTES } from '../sandboxes/provider.ts';
import { parseSkill, SKILL_NAME } from './skill-file.ts';

const inTurn = oneAtATime();

/** The owner's own skills, which `deploy/skills.sh` puts beside the database. They are read anew each time. */
export class OwnSkills {
  readonly #folder: string;

  constructor(dataDir: string) {
    this.#folder = join(dataDir, 'skills');
  }

  text(name: string): string | undefined {
    if (!SKILL_NAME.test(name)) return undefined;

    try {
      return readFileSync(join(this.#folder, name, 'SKILL.md'), 'utf8');
    } catch {
      return undefined;
    }
  }

  list(): Skill[] {
    if (!statSync(this.#folder, { throwIfNoEntry: false })) return [];

    return readdirSync(this.#folder)
      .sort()
      .flatMap((name) => {
        const text = this.text(name);

        return text === undefined ? [] : [parseSkill(name, text)];
      });
  }

  /** Whether the skill is more than its text, and needs a sandbox to use. */
  hasFiles(name: string): boolean {
    return readdirSync(join(this.#folder, name)).some((file) => file !== 'SKILL.md');
  }

  /** Copies the skill's folder to the sandbox, outside every repository, and says where it is. */
  copy(name: string, sandbox: Sandbox, signal: AbortSignal): Promise<string> {
    // Agents that share a sandbox may load the same one side by side.
    return inTurn(sandbox.id, () => this.#copy(name, sandbox, signal));
  }

  async #copy(name: string, sandbox: Sandbox, signal: AbortSignal): Promise<string> {
    const from = join(this.#folder, name);
    const files: Record<string, Bun.BunFile> = {};
    // A link becomes the file it leads to. `Bun.file` keeps what may be run.
    for await (const path of new Bun.Glob('**/*').scan({ cwd: from, dot: true, followSymlinks: true }))
      files[path] = Bun.file(join(from, path));
    // As text: a sandbox's file API takes nothing else.
    const archive = Buffer.from(await new Bun.Archive(files, { compress: 'gzip' }).bytes()).toString('base64');

    if (archive.length > MAX_FILE_BYTES) throw new Error(`The files of ${name} are too large for the sandbox`);
    const folder = platformPath(await sandbox.root(), posix.join('skills', name));
    const upload = `${folder}.tgz.b64`;
    const next = `${folder}.next`;

    await sandbox.mkdir(posix.dirname(folder), signal);
    await sandbox.write(upload, archive, signal);

    const { exitCode } = await sandbox.exec(
      // Another agent may be using the folder that is there, so it is gone only for the moment of the swap.
      `rm -rf ${quote(next)} && mkdir ${quote(next)} && base64 -d ${quote(upload)} | tar -xzf - -C ${quote(next)} && rm -rf ${quote(folder)} && mv ${quote(next)} ${quote(folder)} && rm ${quote(upload)}`,
      30_000,
    );

    if (exitCode !== 0) throw new Error(`The files of ${name} could not be unpacked in the sandbox`);

    return folder;
  }
}

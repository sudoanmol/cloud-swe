/**
 * Path: server/src/prompts/project-context.ts
 * Used by: server/src/tools/registry.ts.
 * Purpose: The `project_context` prompt section: the AGENTS.md or CLAUDE.md files on the way from the base repository up to the sandbox's `/`, found and shown as Pi's coding agent does.
 */

import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

import type { PromptSection } from '@earendil-works/pi-durable';

import { readRepos } from '../git/repos.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { runRemoteCommand } from '../sandbox/remote.ts';
import { quote } from '../shell.ts';

/**
 * Pi's coding agent (`loadContextFileFromDir` in `packages/coding-agent/src/core/resource-loader.ts`) takes a folder's
 * first candidate that is a regular file, following links, and goes on to the next one when it can't be read.
 */
const CANDIDATES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];

type ContextFile = { path: string; content: string };

/**
 * One command walks from `start` up to `/`, as Pi's `loadProjectContextFiles` does from its working folder, and prints
 * each folder's file as its real path, its path and its base64 content, NUL-separated: one sandbox call per request.
 */
function findScript(start: string): string {
  return [
    `d=${quote(start)}`,
    'while :; do',
    `  for name in ${CANDIDATES.join(' ')}; do`,
    '    f="${d%/}/$name"',
    '    if [ -f "$f" ] && text=$(base64 -w 0 2>/dev/null < "$f"); then',
    `      printf '%s\\0%s\\0%s\\0' "$(realpath -e -- "$f")" "$f" "$text"`,
    '      break',
    '    fi',
    '  done',
    '  [ "$d" = / ] && break',
    '  d=$(dirname -- "$d")',
    'done',
  ].join('\n');
}

/** The files root first, each once by its real path, as Pi orders and dedupes them. The decoder drops a BOM, as Pi does. */
function contextFiles(stdout: string): ContextFile[] {
  const fields = stdout.split('\0');
  const records = Array.from({ length: Math.floor(fields.length / 3) }, (_, index) => fields.slice(index * 3));
  const seen = new Set<string>();

  return records
    .flatMap(([real = '', path = '', encoded = '']) => {
      if (seen.has(real)) return [];
      seen.add(real);

      return [{ path, content: new TextDecoder().decode(Buffer.from(encoded, 'base64')) }];
    })
    .toReversed();
}

/** Pi's `renderProjectContext` in `packages/coding-agent/src/core/system-prompt.ts`, word for word. */
function renderProjectContext(files: ContextFile[]): string {
  return [
    'Project-specific instructions and guidelines:',
    ...files.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
  ].join('\n\n');
}

/**
 * Pi's coding agent walks up from the folder it runs in. The agent here runs in the sandbox's working folder, with each
 * repository in a folder below it, so the walk starts at the base repository, or at the working folder when there is
 * none. The section is read before every request, and Pi sends it again only when its text changed. A read that fails
 * throws, so Pi keeps the text the model already has instead of taking the section away.
 */
export const projectContextSection = (host: ToolHost): PromptSection => ({
  key: 'project_context',
  async render(input) {
    // Pi builds the environment just before; without one the sandbox can't be reached now.
    if (!input.env) throw new Error('No sandbox to read context files from');
    const base = (await readRepos(host.storage)).find((repo) => repo.base);
    const start = base ? posix.join(input.env.cwd, base.path) : input.env.cwd;
    const workspace = await toolWorkspace(host);
    const { exitCode, stdout } = await runRemoteCommand(host.env, workspace, findScript(start), undefined, 5_000);

    if (exitCode !== 0) throw new Error('Context files could not be read');
    const files = contextFiles(stdout);

    return files.length > 0 ? renderProjectContext(files) : undefined;
  },
});

import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

import { z } from 'zod';

import type { Diagnostic } from '../../harness/entries.ts';
import { type ToolHost, toolWorkspace } from '../../harness/tool-host.ts';
import { defineTool, type Tool, type ToolOutput } from '../../harness/tools.ts';
import { untilAborted } from '../../lib/concurrency.ts';
import { quote } from '../../lib/text.ts';
import type { Sandbox } from '../../sandboxes/index.ts';
import { placed } from './paths.ts';

const SECONDS = 20;
const MOST_LINES = 100;
const MOST_LINES_AROUND = 300;
const MOST_BYTES = 14 * 1024;
// What `timeout` and ripgrep exit with. A shell adds 128 to the signal that `head` ends ripgrep with once it has enough.
const TIMED_OUT = 124;
const NOT_INSTALLED = 127;
const RG = 'rg --no-config --no-messages --color=never --hidden --sort path';
// The last glob that fits decides, so these come after the model's.
const NEVER = "--glob '!.git' --glob '!.cloud-swe' --glob '!node_modules'";

const path = z.string().optional().describe('Folder or file to look in, the home folder by default');

/**
 * The option for a glob. It finds names at any depth, as people expect of `src/*.ts` whatever folder the repository is
 * in. One that fits every folder is left out, because ripgrep would then look in those that Git ignores too.
 */
function globOption(glob: string, root: string): string[] {
  const [, not = '', path = ''] = /^(!?)(.*)$/s.exec(glob) ?? [];
  const inside = [root, '~'].find((home) => path.startsWith(`${home}/`));

  if (path.startsWith('/') && !inside) throw new Error(`${path} is outside the home folder: give its folder as path`);
  const name = path.slice(inside?.length ?? 0).replace(/^(\.?\/|\*\*\/)*/, '');

  return /^\**$/.test(name) ? [] : [`--glob ${quote(`${not}**/${name}`)}`];
}

type Search = { given: string; options: string[]; glob?: string; mostLines: number };

/** Runs ripgrep over a path, and gives the lines it printed up to a limit. Paths in them are ones `read` takes. */
async function search(
  sandbox: Sandbox,
  { given, options, glob, mostLines }: Search,
  signal: AbortSignal,
): Promise<ToolOutput> {
  const root = await sandbox.root();
  const flags = [...options, ...(glob ? globOption(glob, root) : [])].join(' ');
  const absolute = await placed(sandbox, given);
  const inside = posix.relative(root, absolute) || '.';
  const target = quote(inside.startsWith('..') ? absolute : inside);

  const script = [
    `cd -- ${quote(root)} && [ -e ${target} ] || { printf '\\nmissing'; exit 0; }`,
    // One line more than the limit says that there are more.
    'wrong=$(mktemp)',
    `timeout ${SECONDS} ${RG} ${flags} ${NEVER} -- ${target} 2>"$wrong" </dev/null | head -n ${mostLines + 1} | head -c ${MOST_BYTES}`,
    'status=${PIPESTATUS[0]}',
    `[ -s "$wrong" ] && [ "$status" = 2 ] && { head -c 2000 "$wrong"; status=refused; }`,
    'rm -f "$wrong"',
    `printf '\\n%s' "$status"`,
  ].join('\n');

  // Stopping the run ends only the wait: the search ends by itself, and changes nothing.
  const { stdout } = await untilAborted(sandbox.exec(script, (SECONDS + 5) * 1000), signal);
  const end = stdout.lastIndexOf('\n');
  const [printed, status] = [stdout.slice(0, end), stdout.slice(end + 1)];

  if (status === 'missing') throw new Error(`No such file or folder: ${given}`);
  if (Number(status) === NOT_INSTALLED) throw new Error('ripgrep is not installed in this sandbox');
  if (status === 'refused') throw new Error(printed.trim());
  // The last line may be cut anywhere, also inside a character.
  const isCut = Buffer.byteLength(printed) >= MOST_BYTES;
  const found = printed.split('\n').filter((line) => line !== '');
  const lines = found.slice(0, isCut ? -1 : mostLines).map((line) => line.replace(/^\.\//, ''));

  const more: Diagnostic[] =
    isCut || found.length > mostLines
      ? [{ severity: 'info', code: 'truncated', message: 'There is more. Narrow the search to see it.' }]
      : [];

  const late: Diagnostic[] =
    Number(status) === TIMED_OUT
      ? [{ severity: 'warn', message: `Stopped after ${SECONDS} seconds, before everything was searched.` }]
      : [];

  return { output: lines.join('\n') || 'Nothing found.', diagnostics: [...more, ...late], isWhole: true };
}

/** For an agent without a shell. They change nothing, so one that a restart cut short runs again. */
export const searchTools = (host: ToolHost): Tool[] => [
  defineTool({
    name: 'grep',
    description:
      'Search the contents of files with ripgrep. Returns `path:line:text` for each match, at most 100, sorted by path; a long line is cut. Skips what Git ignores. Set `context` to see the code around each match without reading the file.',
    parameters: z.object({
      pattern: z.string().min(1).describe('Regular expression, in the syntax of ripgrep'),
      path,
      glob: z.string().min(1).optional().describe('Only files whose path matches, such as *.ts or src/**/*.test.ts'),
      ignoreCase: z.boolean().optional(),
      context: z.int().min(0).max(20).optional().describe('Lines to show before and after each match'),
    }),
    replay: 'safe',
    async execute({ pattern, path: given = '.', glob, ignoreCase, context = 0 }, { signal }) {
      const options = [
        '--line-number --with-filename --no-heading --max-columns=240 --max-columns-preview',
        ...(ignoreCase ? ['--ignore-case'] : []),
        ...(context > 0 ? [`--context=${context}`] : []),
        `--regexp ${quote(pattern)}`,
      ];

      const mostLines = context > 0 ? MOST_LINES_AROUND : MOST_LINES;

      return search(await toolWorkspace(host, signal), { given, options, glob, mostLines }, signal);
    },
  }),
  defineTool({
    name: 'glob',
    description: 'Find files by name. Returns their paths, at most 100, sorted. Skips the folders that Git ignores.',
    parameters: z.object({
      pattern: z.string().min(1).describe('Such as *.ts or src/**/*.test.ts'),
      path,
    }),
    replay: 'safe',
    async execute({ pattern, path: given = '.' }, { signal }) {
      const asked = { given, options: ['--files'], glob: pattern, mostLines: MOST_LINES };

      return search(await toolWorkspace(host, signal), asked, signal);
    },
  }),
];

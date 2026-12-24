import { posix } from 'node:path';

import { parse } from '@babel/parser';

import type { Diagnostic } from '../../harness/entries.ts';
import { quote } from '../../lib/text.ts';
import type { Sandbox } from '../../sandboxes/index.ts';

const MOST = 400;

// TypeScript reads its settings with comments and trailing commas.
const COMMENTED = /^[tj]sconfig[^/]*\.json$/;

/** JSON as such, or with the comments some tools allow in their settings. */
function parseJson(text: string) {
  try {
    JSON.parse(text);
  } catch (error) {
    if (!/^\s*\/[/*]|\s\/\//m.test(text)) throw error;
    Bun.JSONC.parse(text);
  }
}

const script = (language: 'typescript' | 'flow', jsx: boolean) => (text: string) => {
  const read = (decorators: 'decorators' | 'decorators-legacy') =>
    void parse(text, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowUndeclaredExports: true,
      plugins: [language, decorators, 'decoratorAutoAccessors', ...(jsx ? ['jsx' as const] : [])],
    });

  try {
    read('decorators');
  } catch (error) {
    // The older decorators, which can also stand before a parameter, are a syntax of their own.
    if (problemOf(() => read('decorators-legacy'), text)) throw error;
  }
};

// Read on the server, never run.
const HERE: Record<string, (text: string) => void> = {
  '.json': parseJson,
  '.ts': script('typescript', false),
  '.mts': script('typescript', false),
  '.cts': script('typescript', false),
  '.tsx': script('typescript', true),
  '.js': script('flow', true),
  '.jsx': script('flow', true),
  '.mjs': script('flow', true),
  '.cjs': script('flow', true),
};

// Read by the language itself in the sandbox, which runs none of it either.
const THERE: Record<string, string> = {
  '.py': `python3 -c 'import ast, sys; ast.parse(open(sys.argv[1], "rb").read(), sys.argv[1])'`,
  '.sh': 'bash -n',
  '.bash': 'bash -n',
};

function problemOf(check: (text: string) => void, text: string): string | undefined {
  try {
    check(text);

    return undefined;
  } catch (error) {
    // Anything else is the parser's own trouble, such as nesting too deep for it.
    return error instanceof SyntaxError ? error.message : undefined;
  }
}

/** What is wrong with a file that was just written, or nothing. `before` is what an edit changed. */
export async function syntaxNotes(
  sandbox: Sandbox,
  path: string,
  after: string,
  before?: string,
): Promise<Diagnostic[]> {
  const kind = posix.extname(path).toLowerCase();
  const here = COMMENTED.test(posix.basename(path)) ? (text: string) => void Bun.JSONC.parse(text) : HERE[kind];
  const there = THERE[kind];
  let problem: string | undefined;

  if (here) {
    problem = problemOf(here, after);
    // It was already broken, or is written in something this parser doesn't know.
    if (problem && before !== undefined && problemOf(here, before)) return [];
  } else if (there) {
    const { exitCode, stdout } = await sandbox
      .exec(`${there} ${quote(path)} 2>&1 | tail -n 4; exit "\${PIPESTATUS[0]}"`, 5000)
      .catch(() => ({ exitCode: 0, stdout: '' }));

    // Above 2 the checker itself is missing or was stopped.
    if (exitCode === 1 || exitCode === 2) problem = stdout.trim();
  }

  return problem ? [{ severity: 'warn', code: 'syntax', message: `Syntax check: ${problem.slice(0, MOST)}` }] : [];
}

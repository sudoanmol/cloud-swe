import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

import { defineRule } from '@oxlint/plugins';

// At or under this many lines a file is short enough to read instead.
export const HEADER_REQUIRED_OVER_LINES = 20;

const ROOT = join(import.meta.dirname, '../../..');

const SOURCE_ROOTS = ['server/src', 'server/test', 'protocol/src', 'protocol/test', 'scripts'];

const IMPORT = /^(?:import|export)\b[^;]*?\bfrom\s+'(\.[^']+)'/gm;
const HEADER = /^\/\*\*\n \* Path: (.+)\n \* Used by: (.+)\n \* Purpose: (.+)\n \*\/\n\n/;

const sourceFiles = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);

    if (statSync(join(ROOT, path)).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);

    return /\.(ts|mjs)$/.test(name) ? [path] : [];
  });

const tree = (path: string) => (path.includes('/test/') || path.endsWith('.test.ts') ? 'test' : 'src');

let importersByFile: Map<string, Set<string>> | undefined;

/** Which files import each file, within the same tree: tests are not listed on the source they exercise. */
function importers(path: string): Set<string> {
  if (!importersByFile) {
    importersByFile = new Map();

    for (const importer of SOURCE_ROOTS.flatMap(sourceFiles)) {
      for (const [, specifier] of readFileSync(join(ROOT, importer), 'utf8').matchAll(IMPORT)) {
        const target = normalize(join(dirname(importer), specifier ?? ''));

        if (tree(importer) !== tree(target)) continue;
        importersByFile.set(target, (importersByFile.get(target) ?? new Set()).add(importer));
      }
    }
  }

  return importersByFile.get(path) ?? new Set();
}

/** `a/{b,c}.ts, d.ts (why)` lists a/b.ts, a/c.ts and d.ts. */
export function listedPaths(usedBy: string): string[] {
  return (usedBy.match(/[\w./-]*(?:\{[^}]+\})?[\w./-]*\.\w+/g) ?? []).flatMap((token) => {
    const braces = /^(.*)\{([^}]+)\}(.*)$/.exec(token);

    return braces ? (braces[2] ?? '').split(',').map((part) => `${braces[1]}${part}${braces[3]}`) : [token];
  });
}

type Facts = { path: string; text: string; importers: ReadonlySet<string>; exists: (path: string) => boolean };

/** Everything wrong with this file's header, as messages. */
export function headerProblems({ path, text, importers: actual, exists }: Facts): string[] {
  const header = HEADER.exec(text);

  if (!header) {
    if (text.trimEnd().split('\n').length <= HEADER_REQUIRED_OVER_LINES && !text.startsWith('/**\n * Path:')) return [];

    return [
      'Start this file with a /** Path / Used by / Purpose */ header followed by a blank line; without the blank line oxfmt moves it when it sorts imports.',
    ];
  }

  const [, stated, usedBy = ''] = header;
  const problems = stated === path ? [] : [`Path says ${stated}; this file is ${path}.`];
  const listed = listedPaths(usedBy);

  for (const missing of listed.filter((entry) => !exists(entry)))
    problems.push(`Used by names ${missing}, which does not exist.`);

  for (const importer of actual) if (!listed.includes(importer)) problems.push(`Used by is missing ${importer}.`);

  for (const entry of listed) {
    if (/\.(ts|mjs)$/.test(entry) && exists(entry) && !actual.has(entry))
      problems.push(`Used by names ${entry}, which does not import this file.`);
  }

  return problems;
}

/** Splits on commas outside braces and parentheses. */
function segments(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';

  for (const char of list) {
    if (char === '{' || char === '(') depth += 1;

    if (char === '}' || char === ')') depth -= 1;

    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }

  return [...parts, current.trim()].filter(Boolean);
}

/** Importers grouped by folder and extension, as `dir/{a,b}.ts`, folders in order. */
export function groupedPaths(paths: ReadonlySet<string>): string[] {
  const groups = new Map<string, string[]>();

  for (const path of paths) {
    const match = /^(.*)\/([^/]+)(\.(?:ts|mjs))$/.exec(path);

    if (!match) continue;
    const key = `${match[1]}/\0${match[3]}`;
    groups.set(key, [...(groups.get(key) ?? []), match[2] ?? '']);
  }

  return [...groups.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, names]) => {
      const [dir, ext] = key.split('/\0');
      const sorted = names.toSorted();

      return sorted.length === 1 ? `${dir}/${sorted[0]}${ext}` : `${dir}/{${sorted.join(',')}}${ext}`;
    });
}

/**
 * The header with its Path and the source files in Used by rewritten from the code. Words and non-source entries in
 * Used by (`pnpm test`, `package.json (pnpm verify)`) stay, in front. Undefined when there is no header to fix or the
 * line would be left empty.
 */
export function fixedHeader(path: string, text: string, actual: ReadonlySet<string>) {
  const header = HEADER.exec(text);

  if (!header) return undefined;
  const [whole, , usedBy = '', purpose = ''] = header;
  const kept = segments(usedBy.replace(/\.$/, '')).filter((part) => !/\.(ts|mjs)\b/.test(part));
  const list = [...kept, ...groupedPaths(actual)];

  if (list.length === 0) return undefined;

  const range: [number, number] = [0, whole.length];

  return {
    range,
    text: `/**\n * Path: ${path}\n * Used by: ${list.join(', ')}.\n * Purpose: ${purpose}\n */\n\n`,
  };
}

export const fileHeaderRule = defineRule({
  meta: {
    type: 'suggestion',
    fixable: 'code',
    docs: { description: 'Require an accurate Path / Used by / Purpose file header.' },
  },
  create(context) {
    const path = relative(ROOT, context.filename);

    return {
      Program() {
        const problems = headerProblems({
          path,
          text: context.sourceCode.text,
          importers: importers(path),
          exists: (entry) => existsSync(join(ROOT, entry)),
        });

        const fixed = problems.length > 0 ? fixedHeader(path, context.sourceCode.text, importers(path)) : undefined;

        for (const message of problems) {
          context.report({
            message: fixed ? `${message} \`pnpm lint:fix\` rewrites the header.` : message,
            loc: { line: 1, column: 0 },
            ...(fixed && { fix: (fixer) => fixer.replaceTextRange(fixed.range, fixed.text) }),
          });
        }
      },
    };
  },
});

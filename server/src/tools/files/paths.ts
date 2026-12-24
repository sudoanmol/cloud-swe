import { type Sandbox, sandboxPath } from '../../sandboxes/index.ts';
import { FileError, statusError } from '../../sandboxes/provider.ts';

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** What macOS makes of a name that a model types plainly: a narrow space before AM or PM, split accents, a curly quote. */
function variants(path: string): string[] {
  const split = path.normalize('NFD');

  return [
    path,
    path.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    split,
    path.replaceAll("'", '\u2019'),
    split.replaceAll("'", '\u2019'),
  ];
}

/** The path as written first, and last without the `@` of a mention. */
const spellings = (path: string) => [
  ...new Set([...variants(path), ...variants(path.replace(UNICODE_SPACES, ' ')), path.replace(/^@/, '')]),
];

/** A limit for one file operation, which starts when the sandbox is there: starting one may take longer. */
export const brief = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(5_000)]);

/** Where a path the model wrote is in the sandbox. */
export const placed = async (sandbox: Sandbox, path: string) => sandboxPath(await sandbox.root(), path);

export type FoundFile = { path: string; absolute: string; info: Awaited<ReturnType<Sandbox['info']>> };

/**
 * The file a path names: as it is written, or else in another spelling that exists. Throws why the first can't be used
 * when none does.
 */
export async function findFile(sandbox: Sandbox, given: string, signal: AbortSignal): Promise<FoundFile> {
  let missing: unknown;

  for (const path of spellings(given)) {
    const absolute = await placed(sandbox, path);

    try {
      return { path, absolute, info: await sandbox.info(absolute, brief(signal)) };
    } catch (error) {
      if (!(error instanceof FileError && error.code === 'not_found')) throw error;
      missing ??= error;
    }
  }

  throw missing;
}

/** Why a file operation failed, as the model is told: never what the provider answered. */
export function reasonOf(error: unknown, path: string): string {
  const failure = error instanceof FileError ? error : statusError(500);

  return failure.code === 'not_found' ? `File not found: ${path}` : `Could not use ${path}. ${failure.message}.`;
}

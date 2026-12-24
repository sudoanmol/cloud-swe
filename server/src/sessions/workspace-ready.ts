import { backgroundOfDeletedSandbox, endCommandsOfDeletedSandbox } from '../commands/background.ts';
import { branchSuffix } from '../git/repos.ts';
import { NOTICE_LIMIT, type StoredSession } from '../harness/session-store.ts';
import { isScout, sandboxOf } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { type ApiFailure, failure } from '../lib/errors.ts';

/**
 * The text the model sees once after its sandbox was deleted and replaced.
 * `repos` describes the repositories and session branches known before the deletion, one per line, and `background`
 * the background commands that were running in it, which ended with it.
 */
export function sandboxReplacedNotice(repos: readonly string[], background: readonly string[] = []): string {
  const ended =
    background.length === 0
      ? ''
      : `\n\nThese background commands were running and ended with the old sandbox; they were not restarted:\n${background
          .slice(0, 8)
          .map((command) => `- ${command.slice(0, 200)}`)
          .join('\n')}`;

  // An oversized notice would block every later message, so the list gets what the fixed text leaves, with a margin.
  let room = NOTICE_LIMIT - 1500 - ended.length;

  const listed = repos
    .values()
    .filter((repo) => (room -= repo.length + 3) >= 0)
    .map((repo) => `- ${repo}`)
    .toArray();

  const omitted = repos.length - listed.length;

  const known =
    repos.length === 0
      ? ''
      : `\n\nRepositories and session branches known before the deletion:\n${listed.join('\n')}${omitted > 0 ? `\n- and ${omitted} more` : ''}`;

  return (
    'Your previous sandbox was deleted after a long period of inactivity and this is a new, empty one. ' +
    'Earlier file edits in this conversation no longer exist here. ' +
    'Check for pushed work and re-clone it before continuing. ' +
    "If you can't find the work, tell the user what's gone and ask where to go next instead of guessing." +
    known +
    ended
  );
}

/** Gives the session a new, empty sandbox in place of its deleted one, or says why it can't have one. */
async function replaceWorkspace(host: ToolHost, session: StoredSession) {
  const { store, workspaces } = host;
  const replaced = await workspaces.replace(session.id, session.workspace.id);

  if (typeof replaced === 'string') return replaced;

  const repos = store.repos().repos.map((repo) => {
    const branches = repo.start?.branch ?? `cloud-swe/*-${branchSuffix(session.id)}`;

    return `${repo.url} at ${repo.path}, session branches ${branches}`;
  });

  const background = backgroundOfDeletedSandbox(store, session.workspace.id).map(
    (row) => `${row.command} (background command ${row.id})`,
  );

  store.rebindWorkspace(replaced.id, sandboxReplacedNotice(repos, background));
  // The new sandbox has none of the old one's processes, background commands included. The notice says so.
  endCommandsOfDeletedSandbox(host, true);

  return undefined;
}

/** Undefined once the session can take a message, its sandbox asleep or not, else the error to answer it with. */
export async function readyWorkspace(host: ToolHost): Promise<ApiFailure | undefined> {
  if (isScout(host.store)) {
    const place = sandboxOf(host.store);

    // Its tools say so when its parent's sandbox can't be used, and only its parent may replace that one.
    if (place) await host.workspaces.ready(place.sessionId, place.workspaceId);

    return undefined;
  }

  const session = host.store.requireSession();
  const unready = await host.workspaces.ready(session.id, session.workspace.id);
  const refused = unready === 'expired' ? await replaceWorkspace(host, session) : unready;

  if (!refused) return undefined;

  if (refused === 'limit') return failure('sandbox_limit_reached', { limit: host.env.MAX_SANDBOXES });

  return failure(refused === 'no_room' ? 'sandbox_no_room' : 'sandbox_not_ready');
}

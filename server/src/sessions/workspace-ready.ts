import { backgroundOfDeletedSandbox, endCommandsOfDeletedSandbox } from '../commands/background.ts';
import type { StateDb } from '../db/state.ts';
import { branchSuffix } from '../git/repos.ts';
import { NOTICE_LIMIT, SessionStore } from '../harness/session-store.ts';
import { sharing } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import { type ApiFailure, failure } from '../lib/errors.ts';
import { isShortage, WORKSPACE_API_ERROR } from '../sandboxes/errors.ts';
import type { Place } from '../sandboxes/room.ts';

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
    "If you can't find the work, say what's gone and ask where to go next instead of guessing." +
    known +
    ended
  );
}

/**
 * Gives a chat a new, empty sandbox in place of its deleted one, or says why it can't have one. The subagents that share
 * it move with it, and each of them is told.
 */
async function replaceWorkspace(host: ToolHost, { sessionId, workspaceId }: Place) {
  const { db } = host.store;
  const replaced = await host.workspaces.replace(sessionId, workspaceId);

  if (typeof replaced === 'string') return replaced;

  db.transaction(() => {
    for (const id of sharing(db, sessionId)) {
      const store = new SessionStore(db, id);
      const { workspace } = store.requireSession();

      // Another message may have moved it already, and what runs now runs in the new one.
      if (workspace.id === replaced.id) continue;

      const repos = store.repos().repos.map((repo) => {
        // A subagent leaves pushing to its parent, unless its task says otherwise.
        const own = [...new Set([sessionId, id])].map((chat) => `cloud-swe/*-${branchSuffix(chat)}`).join(' and ');
        const branches = repo.start?.branch ?? own;

        return `${repo.url} at ${repo.path}, session branches ${branches}`;
      });

      const background = backgroundOfDeletedSandbox(store, workspace.id).map(
        (row) => `${row.command} (background command ${row.id})`,
      );

      store.rebindWorkspace(replaced.id, sandboxReplacedNotice(repos, background));
      // The new sandbox has none of the old one's processes, background commands included. The notice says so, but
      // nothing is sure to start a run that reads it, so a chat that waits for a command is woken as well.
      endCommandsOfDeletedSandbox({ ...host, store }, workspace.id);
    }
  });

  return undefined;
}

const wentBackNotice = (savedAt: string | undefined) =>
  `Your sandbox was lost while it ran and went back to its last save${savedAt ? `, from ${savedAt}` : ', mostly from a minute before'}. ` +
  'File edits, commits and installs after that are gone, although this conversation shows them. ' +
  'Before you go on, compare your latest changes with what is there, and make again what is missing.';

/** Tells every chat that works in the sandbox, with the model's next request, that it goes back to its last save. */
export function tellWentBack(db: StateDb, sessionId: string, savedAt: string | undefined) {
  for (const id of sharing(db, sessionId)) new SessionStore(db, id).addNotice(wentBackNotice(savedAt));
}

/** Undefined once the session can take a message, its sandbox asleep or not, else the error to answer it with. */
export async function readyWorkspace(host: ToolHost): Promise<ApiFailure | undefined> {
  const place = host.store.place();

  // A subagent whose parent was deleted can still answer. Its tools say that the sandbox is gone.
  if (!place) return undefined;
  const unready = await host.workspaces.ready(place.sessionId, place.workspaceId);
  const refused = unready === 'expired' ? await replaceWorkspace(host, place) : unready;

  if (!refused) return undefined;

  return failure(isShortage(refused) ? WORKSPACE_API_ERROR[refused] : 'sandbox_not_ready');
}

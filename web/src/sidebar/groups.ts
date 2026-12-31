import type { SessionSummary } from '@cloud-swe/protocol';

/** Anything on its way, also what starts by itself later. */
export function isWorking({ run }: Pick<SessionSummary, 'run'>) {
  switch (run.kind) {
    case 'running':
    case 'cancelling':
    case 'retrying':
    case 'waiting':
      return true;
    case 'failed':
      return run.for !== undefined;
    case 'idle':
    case 'completed':
    case 'cancelled':
    case 'uncertain':
      return false;
  }
}

type Status = { text: string; tone: 'attention' | 'working' | 'danger' | 'quiet' };

/** What a chat's row says about it. */
export function statusOf(chat: Pick<SessionSummary, 'run' | 'openRequests'>): Status {
  const { run } = chat;
  if (chat.openRequests > 0) return { text: 'Question', tone: 'attention' };

  switch (run.kind) {
    case 'running':
      return { text: 'Working', tone: 'working' };
    case 'cancelling':
      return { text: 'Stopping', tone: 'working' };
    case 'retrying':
      return { text: 'Trying again', tone: 'working' };
    case 'waiting':
      return { text: run.for === 'subagents' ? 'Waiting for subagents' : 'Waiting for a command', tone: 'working' };
    case 'failed':
      return run.for === undefined
        ? { text: 'Failed', tone: 'danger' }
        : { text: run.for === 'subagents' ? 'Waiting for subagents' : 'Waiting for a command', tone: 'working' };
    case 'uncertain':
      return { text: 'Needs a look', tone: 'attention' };
    case 'cancelled':
      return { text: 'Stopped', tone: 'quiet' };
    case 'completed':
      return { text: 'Done', tone: 'quiet' };
    case 'idle':
      return { text: 'Not started', tone: 'quiet' };
  }
}

/** A chat, and those that its agent made and that are worth a row of their own right now. */
export type Family = { chat: SessionSummary; subagents: SessionSummary[] };

/** The repository chosen in the filter: its address, `none` for chats without one, or null for all chats. */
export type RepoFilter = string | null;

const isOfRepo = ({ baseRepo }: Pick<SessionSummary, 'baseRepo'>, repo: RepoFilter) =>
  repo === null || (baseRepo?.url ?? 'none') === repo;

/**
 * The chats that aren't settled, newest first: those that wait for the person, which is every one that isn't at work, and
 * those at work. A subagent is under the chat it works for, while it works or asks: otherwise its work is in that chat's
 * hands. One whose chat isn't here stands alone.
 */
export function groupsOf(sessions: readonly SessionSummary[], repo: RepoFilter) {
  const byId = new Map(sessions.map((chat) => [chat.id, chat]));

  const headOf = (chat: SessionSummary): SessionSummary => {
    const parent = chat.parentId && byId.get(chat.parentId);

    return parent ? headOf(parent) : chat;
  };

  const families = new Map<string, Family>();
  for (const chat of sessions) if (headOf(chat) === chat) families.set(chat.id, { chat, subagents: [] });

  for (const chat of sessions) {
    const head = headOf(chat);
    const isShown = isWorking(chat) || chat.openRequests > 0;
    if (head !== chat && isShown) families.get(head.id)?.subagents.push(chat);
    if (head === chat && chat.parentId && !isShown) families.delete(chat.id);
  }

  const needsYou: Family[] = [];
  const working: Family[] = [];

  for (const family of families.values()) {
    if (!isOfRepo(family.chat, repo)) continue;
    const all = [family.chat, ...family.subagents];
    const isBusy = all.some(isWorking) && !all.some(({ openRequests }) => openRequests > 0);
    (isBusy ? working : needsYou).push(family);
  }

  return { needsYou, working };
}

/** The repositories to filter by, by name: those of the chats, and the one chosen, even when its last chat is gone. */
export function reposOf(sessions: readonly SessionSummary[], chosen: RepoFilter) {
  const names = new Map(sessions.flatMap(({ baseRepo }) => (baseRepo ? [[baseRepo.url, baseRepo.name] as const] : [])));
  if (chosen && chosen !== 'none' && !names.has(chosen)) names.set(chosen, chosen.replace(/^https:\/\/[^/]+\//, ''));

  return [...names].map(([url, name]) => ({ url, name })).sort((a, b) => a.name.localeCompare(b.name));
}

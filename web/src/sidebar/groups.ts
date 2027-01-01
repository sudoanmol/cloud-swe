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

/** What a person has to answer or look at before it goes on. */
const isStuck = (chat: SessionSummary) =>
  chat.run.kind === 'uncertain' || (chat.run.kind === 'failed' && !isWorking(chat));

type Status = { text: string; tone: 'attention' | 'working' | 'danger' | 'quiet' };

/** What a chat's row says about it: nothing when it is done, which most chats are. */
export function statusOf(chat: Pick<SessionSummary, 'run' | 'openRequests'>): Status | undefined {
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
      return undefined;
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
 * The chats that aren't settled, newest first: those that can't go on without the person, those at work, and the rest,
 * which are done or not begun. A subagent is under the chat it works for, while it works or asks: otherwise its work is in that chat's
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

  const groups = { needsYou: [] as Family[], rest: [] as Family[], working: [] as Family[] };

  for (const family of families.values()) {
    if (!isOfRepo(family.chat, repo)) continue;
    const all = [family.chat, ...family.subagents];
    if (all.some(({ openRequests }) => openRequests > 0)) groups.needsYou.push(family);
    else if (all.some(isWorking)) groups.working.push(family);
    else if (all.some(isStuck)) groups.needsYou.push(family);
    else groups.rest.push(family);
  }

  return groups;
}

/**
 * What there is to filter by: the repositories of the chats by name, and none. The chosen one is there even when its last
 * chat is gone. Empty when it would change nothing.
 */
export function filtersOf(sessions: readonly SessionSummary[], chosen: RepoFilter) {
  const names = new Map(sessions.flatMap(({ baseRepo }) => (baseRepo ? [[baseRepo.url, baseRepo.name] as const] : [])));
  if (chosen && chosen !== 'none' && !names.has(chosen)) names.set(chosen, chosen.replace(/^https:\/\/[^/]+\//, ''));
  const filters = [...names].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  if (chosen === 'none' || sessions.some(({ baseRepo }) => !baseRepo))
    filters.push({ value: 'none', label: 'No repository' });

  return filters.length > 1 || chosen !== null ? filters : [];
}

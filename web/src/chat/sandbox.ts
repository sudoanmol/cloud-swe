import type { Session, WorkspaceWait } from '@cloud-swe/protocol';

const WAITS: Record<WorkspaceWait['for'], string> = {
  memory: 'The sandbox server has no memory left.',
  machine: 'The provider has no machine free.',
  starts: 'The provider allows no more starts for now.',
  limit: 'The provider allows no more sandboxes at once.',
  answer: 'The provider doesn’t answer.',
  sandbox: 'It didn’t start, so it rests before the next try.',
};

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

const MINUTE = 60_000;

/** How long it still stays awake. */
function untilSleep(sleepsAt: string, now: number) {
  // The time it is given goes by whole minutes, so up to one of these is over already.
  const minutes = Math.floor((Date.parse(sleepsAt) - now) / MINUTE);
  if (minutes < 1) return 'Falls asleep any moment now.';
  if (minutes === 1) return 'Falls asleep in a minute.';

  return `Falls asleep in ${minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`}.`;
}

export type SandboxFacts = Pick<Session['workspace'], 'state' | 'wait' | 'sleepsAt'>;

type Shown = { tone: 'awake' | 'resting' | 'coming' | 'failing'; name: string; about?: string };

/** What the chat's sandbox is at, in words, and what that means for the person. */
export function sandboxOf({ state, wait, sleepsAt }: SandboxFacts, now: number): Shown {
  if (state === 'running')
    return { tone: 'awake', name: 'Awake', ...(sleepsAt && { about: untilSleep(sleepsAt, now) }) };
  if (state === 'stopped')
    return { tone: 'resting', name: 'Asleep', about: 'Wakes up when the agent needs it, with its files.' };
  if (state === 'starting') return { tone: 'coming', name: 'Starting' };
  if (state === 'waiting') {
    const why = wait ? WAITS[wait.for] : 'It can’t start yet.';
    const next = wait?.nextTryAt ? ` Next try at ${time.format(new Date(wait.nextTryAt))}.` : '';

    return { tone: 'coming', name: 'Waiting to start', about: why + next };
  }
  if (state === 'unreachable')
    return { tone: 'failing', name: 'Not answering', about: 'The next message tries it again.' };

  return { tone: 'resting', name: 'Deleted', about: 'The next message brings a new one, without what wasn’t pushed.' };
}

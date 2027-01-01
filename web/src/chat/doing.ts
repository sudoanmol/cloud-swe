import type { Session } from '@cloud-swe/protocol';

import { PROVIDERS } from '../data/providers.ts';
const PROBLEMS: Partial<Record<Extract<Session['run'], { kind: 'retrying' }>['code'], string>> = {
  overloaded: 'is overloaded',
  rate_limited: 'asks for a pause',
};

// A chat can outlive a provider.
const NAMES: Partial<Record<string, { name: string }>> = PROVIDERS;

type Doing = { words: string; isWaiting: boolean; until?: string };

/** What the chat is at right now, or undefined when it isn't at anything. */
export function doingOf({ run, compacting, workspace, model }: Session, isWriting: boolean): Doing | undefined {
  const waitsFor = run.kind === 'waiting' || run.kind === 'failed' ? run.for : undefined;
  if (waitsFor)
    return { words: waitsFor === 'subagents' ? 'Waiting for a subagent' : 'Waiting for a command', isWaiting: true };
  if (run.kind === 'cancelling') return { words: 'Stopping', isWaiting: true };
  if (run.kind === 'retrying')
    return {
      words: `${NAMES[model.provider]?.name ?? model.provider} ${PROBLEMS[run.code] ?? 'didn’t answer'}`,
      isWaiting: true,
      until: run.nextAttemptAt,
    };
  if (compacting) return { words: 'Compacting', isWaiting: false };
  if (run.kind !== 'running') return undefined;
  // It thinks and writes without one.
  if (isWriting) return { words: 'Working', isWaiting: false };
  if (workspace.state === 'waiting') return { words: 'Waiting for a sandbox', isWaiting: true };
  if (workspace.state === 'starting') return { words: 'Getting the sandbox ready', isWaiting: false };

  return { words: 'Working', isWaiting: false };
}

export const isAtSomething = (session: Session) => doingOf(session, false) !== undefined;

/** Whether the last thing the agent did ended badly. */
export const hasProblem = ({ run }: Session) =>
  (run.kind === 'failed' && run.for === undefined) || run.kind === 'uncertain';

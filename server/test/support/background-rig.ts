import assert from 'node:assert/strict';

import type { Session } from '@cloud-swe/protocol';
import { BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';

import type { Rig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { type Call, call, model } from './rig.ts';

/** Waits short enough for a test to see a command go silent. */
export const FAST_COMMANDS = {
  COMMAND_SILENCE_MS: '2500',
  COMMAND_STOP_MS: '1500',
  COMMAND_CONFIRM_MS: '800',
  BACKGROUND_START_WAIT_MS: '1500',
  SANDBOX_STATE_CACHE_MS: '200',
};

export const background = (command: string) => call('bash', { command, background: true });

/** The scripted model answers each request with the next step's calls, then with plain text. */
export function script(rig: Rig, ...steps: Call[][]) {
  rig.setAnswer(() => modelAnswer(model.id, steps.shift() ?? []));
}

export const commands = async (rig: Rig, id: string) => (await rig.session(id)).backgroundCommands;

export const commandPath = (session: Session, commandId: string) =>
  `/v1/sessions/${session.id}/background-commands/${commandId}`;

export async function output(rig: Rig, session: Session, commandId: string, offset?: number) {
  const response = await rig.api(
    `${commandPath(session, commandId)}/output${offset === undefined ? '' : `?offset=${offset}`}`,
  );

  assert.equal(response.status, 200, await response.clone().text());

  return BackgroundOutput.parse(await response.json());
}

export async function stop(rig: Rig, session: Session, commandId: string) {
  const response = await rig.api(`${commandPath(session, commandId)}/stop`, {});
  assert.equal(response.status, 200, await response.clone().text());

  return BackgroundCommand.parse(await response.json());
}

/** Sends a message whose run makes the scripted calls, and waits for the run to end. */
export async function run(rig: Rig, session: Session, ...steps: Call[][]) {
  script(rig, ...steps);

  return rig.run(session.id, 'go');
}

/**
 * Path: server/src/sessions/background.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: The app's side of background commands: reading output, live while the sandbox runs and saved otherwise, and stopping one, at once while the sandbox runs and at its next wake-up while it sleeps.
 */

import { type BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';

import { failure, type Result, success } from '../errors.ts';
import {
  backgroundCommandView,
  backgroundOutput,
  readBackground,
  requestStop,
  stopBackground,
} from '../sandbox/background.ts';
import { endCommandsOfDeletedSandbox } from '../sandbox/command-lifecycle.ts';
import { isOpenRecord } from '../sandbox/command-records.ts';
import { runningWorkspace, type ToolHost } from '../sandbox/host.ts';
import { outputSlice } from '../sandbox/output-slice.ts';

export type BackgroundAction =
  | { kind: 'output'; commandId: string; offset: number }
  | { kind: 'stop'; commandId: string };

/**
 * The output from `offset`, live only from a sandbox the provider says runs right now: a sleeping one is never woken
 * for it, as that could pass the sandbox cap.
 */
async function output(host: ToolHost, commandId: string, offset: number, changed: () => void) {
  const before = await readBackground(host.storage, commandId);

  if (!before) return failure('background_command_not_found');
  const { state, workspace } = await runningWorkspace(host);

  if (state === 'deleted') {
    // The sandbox is gone, and its open commands with it.
    if (await endCommandsOfDeletedSandbox(host)) changed();
  }

  const read = await backgroundOutput(host, workspace, commandId);

  if (!read) return failure('background_command_not_found');

  if (read.row.record.kind !== before.record.kind) changed();
  const slice = outputSlice(read.window, read.outputBytes, offset);

  return success(
    BackgroundOutput.parse({
      command: backgroundCommandView(read.row),
      live: read.live,
      offset: slice.offset,
      outputBytes: slice.outputBytes,
      skippedBytes: slice.skippedBytes,
      text: slice.text,
    }),
  );
}

/**
 * Stops a command at the user's request. Ending one that already ended changes nothing. A sleeping sandbox is never
 * woken for it: the command is frozen and costs nothing, so the stop is marked and the first look after the next
 * wake-up carries it out.
 */
async function stop(host: ToolHost, commandId: string, changed: () => void) {
  const row = await readBackground(host.storage, commandId);

  if (!row) return failure('background_command_not_found');

  if (!isOpenRecord(row.record)) return success(backgroundCommandView(row));
  const { state, workspace } = await runningWorkspace(host);

  if (state === 'deleted') {
    // The sandbox is gone, and the command with it.
    if (await endCommandsOfDeletedSandbox(host)) changed();

    return success(backgroundCommandView((await readBackground(host.storage, commandId)) ?? row));
  }

  const stopped = workspace
    ? await stopBackground(host, workspace, commandId, 'user')
    : await requestStop(host, commandId, 'user');

  changed();

  return success(backgroundCommandView(stopped ?? row));
}

/** One of the app's background command requests. `changed` tells streams and the list row about a state it moved. */
export function backgroundRequest(
  host: ToolHost,
  action: BackgroundAction,
  changed: () => void,
): Promise<Result<BackgroundOutput | BackgroundCommand>> {
  return action.kind === 'output'
    ? output(host, action.commandId, action.offset, changed)
    : stop(host, action.commandId, changed);
}

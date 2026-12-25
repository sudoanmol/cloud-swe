import { type BackgroundCommand, BackgroundOutput } from '@cloud-swe/protocol/background';

import type { ToolHost } from '../harness/tool-host.ts';
import { failure, logFault, type Result, success } from '../lib/errors.ts';
import { backgroundCommandView, listOpenBackground, readBackground } from './background-store.ts';
import { backgroundOutput, endCommandsOfDeletedSandbox, requestStop, stopBackground } from './background.ts';
import { outputSlice } from './output-slice.ts';

// The app's background command requests. `changed` tells streams and the list row about a state one moved.

/** The session's sandbox if the provider says it runs right now. A deleted one took its open commands with it. */
async function running(host: ToolHost, changed: () => void) {
  const place = host.store.place();
  const found = place
    ? await host.workspaces.running(place.sessionId, place.workspaceId)
    : { state: 'deleted' as const, sandbox: undefined };

  if (found.state === 'deleted' && endCommandsOfDeletedSandbox(host, place?.workspaceId)) changed();

  return found;
}

/**
 * The output from `offset`, live only from a sandbox the provider says runs right now: a sleeping one is never woken
 * for it, as that could pass the sandbox cap.
 */
export async function commandOutput(
  host: ToolHost,
  commandId: string,
  offset: number,
  changed: () => void,
): Promise<Result<BackgroundOutput>> {
  const before = readBackground(host.store, commandId);

  if (!before) return failure('background_command_not_found');
  const { sandbox } = await running(host, changed);
  const read = await backgroundOutput(host, sandbox, commandId);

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
export async function stopCommand(
  host: ToolHost,
  commandId: string,
  changed: () => void,
): Promise<Result<BackgroundCommand>> {
  const row = readBackground(host.store, commandId);

  if (!row) return failure('background_command_not_found');

  if (row.endedAt !== null) return success(backgroundCommandView(row));
  const { state, sandbox } = await running(host, changed);

  if (state === 'deleted') return success(backgroundCommandView(readBackground(host.store, commandId) ?? row));

  const stopped = sandbox
    ? await stopBackground(host, sandbox, commandId, 'user')
    : requestStop(host, commandId, 'user');

  changed();

  return success(backgroundCommandView(stopped ?? row));
}

/**
 * Carries out the stops that are asked for: by the end of a run or of its wait, or before a restart. One that can't be is
 * sent again at the next look, as any stop is.
 */
export async function carryOutStops(host: ToolHost, changed: () => void): Promise<void> {
  const asked = listOpenBackground(host.store).filter(({ record }) => record.stoppedBy);

  for (const { reason } of (await Promise.allSettled(asked.map(({ id }) => stopCommand(host, id, changed)))).filter(
    (stopped) => stopped.status === 'rejected',
  ))
    logFault('A command was not stopped', reason);
}

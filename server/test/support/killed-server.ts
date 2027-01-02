import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { modelAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { type Call, model } from './rig.ts';
import { answerFetch, DOCKER, realFetch, start } from './server.ts';

const { COMMAND = '', DATA_DIR = '', KILL_AT, MASTER_KEY = '' } = process.env;

const die = () => process.kill(process.pid, 'SIGKILL');
const answered = Promise.withResolvers<void>();

answerFetch(async (request) => {
  const { hostname, pathname } = new URL(request.url);

  if (hostname === 'api.github.com') return Response.json([]);

  if (hostname === 'api.anthropic.com') {
    const body = await request.text();
    const titled = titledMessage(body);

    if (titled !== undefined) return titleAnswer(titled);

    // Reading changes nothing, so a read cut short simply runs again.
    const calls: Call[] = [
      { id: 'only-command', name: 'bash', arguments: { command: COMMAND } },
      { id: 'only-read', name: 'read', arguments: { path: '/etc/hostname' } },
    ];

    answered.resolve();

    return modelAnswer(model.id, toolResults(body).length > 0 ? [] : calls);
  }

  // The provider makes the sandbox, and the server dies without hearing so, with the command waiting for it.
  if (KILL_AT === 'making' && request.method === 'PUT' && /^\/workspaces\/[^/]+$/.test(pathname)) {
    await realFetch(request);
    await answered.promise;
    // A quiet period, in which a command that did not wait for the sandbox would be sent.
    await setTimeout(500);
    die();
  }

  // The first clone, which ends the set-up of a chat's sandbox.
  if (pathname.endsWith('/commands') && (await request.clone().text()).includes('git clone')) {
    if (KILL_AT === 'set-up') {
      await answered.promise;
      die();
    }

    await appendFile(join(DATA_DIR, 'clones.txt'), 'x');

    return realFetch(request);
  }

  const command = pathname.endsWith('/commands');

  if (command && KILL_AT === 'before') die();
  const response = await realFetch(request);

  if (command && KILL_AT === 'after') die();

  return response;
});

const { server } = start(DATA_DIR, {
  ...DOCKER,
  MASTER_KEY,
  ANTHROPIC_API_KEY: 'fake-key',
  COMMAND_SILENCE_MS: '2500',
  COMMAND_CONFIRM_MS: '800',
  SANDBOX_LANDING_MS: '500',
});

console.log(server.url.href);

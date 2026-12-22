/**
 * Path: server/test/killed-server.ts
 * Used by: the killed-server test, as a process of its own.
 * Purpose: A server that dies, as in a power cut, at the moment KILL_AT names: `before` or `after` the sandbox gets its first command. Its model asks for COMMAND once.
 */

import { modelAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { toolResults } from './provider-request.ts';
import { model } from './rig.ts';
import { answerFetch, DOCKER, realFetch, start } from './server.ts';

const { COMMAND = '', DATA_DIR = '', KILL_AT, MASTER_KEY = '' } = process.env;

const die = () => process.kill(process.pid, 'SIGKILL');

answerFetch(async (request) => {
  const { hostname, pathname } = new URL(request.url);

  if (hostname === 'api.github.com') return Response.json([]);

  if (hostname === 'api.anthropic.com') {
    const body = await request.text();
    const titled = titledMessage(body);

    if (titled !== undefined) return titleAnswer(titled);
    const call = { id: 'only-call', name: 'bash', arguments: { command: COMMAND } };

    return modelAnswer(model.id, toolResults(body).length > 0 ? [] : [call]);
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
});

console.log(server.url.href);

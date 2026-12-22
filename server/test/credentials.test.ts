/**
 * Path: server/test/credentials.test.ts
 * Used by: bun run test.
 * Purpose: Model keys in a session: a provider's own error text never gets out, a changed key counts from the next request, and no key reaches a sandbox or a database.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiError } from '@cloud-swe/protocol';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';

import { sessionProvider } from '../src/sessions/models.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { model, storedText } from './rig.ts';
import { sandboxFile } from './sandbox-reader.ts';

test('synchronous provider failures and truncated streams terminate with sanitized errors', async () => {
  const provider = anthropicProvider();
  const [first] = provider.getModels();
  assert.ok(first);

  const noImages = async () => {
    throw new Error('No attachments in this test');
  };

  for (const [streamSimple, errorMessage] of [
    [
      () => {
        throw new Error('private-provider-detail');
      },
      'Model request failed',
    ],
    [
      () => {
        const stream = createAssistantMessageEventStream();
        stream.end();

        return stream;
      },
      'Model provider internal error',
    ],
  ] as const) {
    const safe = sessionProvider({ ...provider, streamSimple }, noImages);
    const response = await safe.streamSimple(first, normalizeContext({ messages: [] })).result();
    assert.equal(response.stopReason, 'error');
    assert.equal(response.errorMessage, errorMessage);
    assert.equal(JSON.stringify(response).includes('private-provider-detail'), false);
  }
});

test('a changed key counts from the next message, and a deleted one refuses it', { timeout: 60_000 }, async () => {
  const rig = await lifecycleRig({ ANTHROPIC_API_KEY: 'server-key' });
  const seen: string[] = [];

  rig.setAnswer((_body, request) => {
    seen.push(request.headers.get('x-api-key') ?? '');

    return modelAnswer(model.id);
  });

  const path = '/v1/credentials/models/anthropic';

  try {
    const { id } = await rig.create();
    const text = 'hello … scan-marker';

    const answered = async () => {
      await rig.accepted(await rig.send(id, text));
      assert.equal((await rig.settled(id)).run.kind, 'completed');
    };

    await answered();
    assert.equal((await rig.api(path, { key: 'client-key-one' }, 'PUT')).status, 200);
    await answered();
    await rig.restart();
    await answered();
    assert.equal((await rig.api(path, { key: 'client-key-two' }, 'PUT')).status, 200);
    await answered();
    assert.deepEqual(seen, ['server-key', 'client-key-one', 'client-key-one', 'client-key-two']);

    assert.equal((await rig.api(path, {}, 'DELETE')).status, 200);
    const refused = await rig.send(id, text);
    assert.equal(refused.status, 503);
    assert.deepEqual(ApiError.parse(await refused.json()).error, {
      code: 'model_unavailable',
      message: 'Add your Anthropic API key in Settings, then try again.',
    });
    assert.equal(seen.length, 4);

    const stored = await storedText(rig.dataDir);
    assert.ok(stored.includes(text), 'the scan finds the stored message');
    assert.equal(/(?:client|server)-key/.test(stored), false);
  } finally {
    await rig.close();
  }
});

test('the model API key never enters the sandbox environment or files', { timeout: 60_000 }, async () => {
  const sentinel = 'sk-ant-boundary-sentinel-never-in-sandbox';
  const control = 'sandbox-scan-control-marker';
  const seenKeys: string[] = [];
  const rig = await lifecycleRig({ ANTHROPIC_API_KEY: sentinel });

  const scanScript = [
    `printf '%s\\n' '${control}' > control.txt`,
    `{ env; grep -rnF '${control}' . "$HOME" /tmp 2>/dev/null || true; } > control-scan.txt`,
    `{ env; grep -rnF '${sentinel}' . "$HOME" /tmp /etc/cloud-swe 2>/dev/null || true; } > secret-scan.txt`,
  ].join('\n');

  let calls = 0;

  rig.setAnswer((_, request) => {
    seenKeys.push(request.headers.get('x-api-key') ?? '');
    calls += 1;

    return modelAnswer(model.id, calls === 1 ? [rig.bash(scanScript)] : []);
  });

  try {
    const session = await rig.create();
    await rig.accepted(await rig.send(session.id, 'check sandbox for model key'));
    const done = await rig.settled(session.id);
    assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
    assert.ok(seenKeys.includes(sentinel), 'the session actually called the model with the sentinel key');

    const controlOutput = (await sandboxFile(session.workspace.id, 'control-scan.txt')) ?? '';
    assert.equal(controlOutput.includes(control), true, 'positive control: the scan finds a planted marker');

    const secretOutput = (await sandboxFile(session.workspace.id, 'secret-scan.txt')) ?? '';
    assert.equal(secretOutput.includes(sentinel), false, 'the model API key never appears in sandbox env or files');
  } finally {
    await rig.close();
  }
});

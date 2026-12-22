/**
 * Path: server/test/provider-live.test.ts
 * Used by: bun run test.
 * Purpose: Each provider's real models: a session on one runs a tool and sees an image, and its title model names a request in one short line. Runs only for the providers whose flag is on (--anthropic, --google, --openai), and is billed at cents a run.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse, SESSION_TITLE_LIMIT } from '@cloud-swe/protocol';
import { MessageOperation } from '@cloud-swe/protocol/storage';

import { readEnv } from '../src/env.ts';
import { registerRepo } from '../src/repos.ts';
import { sessionModels } from '../src/sessions/models.ts';
import { writeTitle } from '../src/sessions/title.ts';
import { fakeSession, storedSession } from './fakes.ts';
import { solidPng } from './images.ts';
import { lifecycleRig } from './lifecycle-rig.ts';
import { headers } from './rig.ts';
import { sandboxRun } from './sandbox-reader.ts';
import { DOCKER, realFetch, settings } from './server.ts';

// The cheapest model of each provider that a session can run on.
const PROVIDERS = [
  { provider: 'anthropic', id: 'claude-haiku-5-5', setting: 'ANTHROPIC_API_KEY', host: 'api.anthropic.com' },
  { provider: 'google', id: 'gemini-helium', setting: 'GEMINI_API_KEY', host: 'generativelanguage.googleapis.com' },
  { provider: 'openai', id: 'gpt-6.2-sol', setting: 'OPENAI_API_KEY', host: 'api.openai.com' },
] as const;

// `bun run test` passes a provider's key to the tests only when its flag is on.
const keyOf = (setting: (typeof PROVIDERS)[number]['setting']) => process.env[setting] ?? '';

const REQUEST = [
  'hey so the session list in the iOS app sometimes shows the same chat twice after I pull to refresh,',
  'usually right after a run finishes. I think the cursor paging in the server skips or repeats a row when',
  'updatedAt changes between pages. Can you find out why and fix it? Use the existing tests as a guide, add one',
  'that reproduces it, and do not open a PR yet.',
].join(' ');

for (const { provider, id, setting, host } of PROVIDERS) {
  const key = keyOf(setting);

  test(
    `${provider}: a session runs a tool, sees an image and is billed`,
    { skip: !key, timeout: 300_000 },
    async () => {
      const rig = await lifecycleRig({ [setting]: key });
      rig.setIntercept((request, forward) => (request.host === host ? forward() : undefined));
      rig.setAnswer((body, request) =>
        realFetch(request.url, { method: request.method, headers: request.headers, body, signal: request.signal }),
      );

      try {
        const created = await rig.api('/v1/sessions', { operationId: crypto.randomUUID(), model: { provider, id } });
        assert.equal(created.status, 201, await created.clone().text());
        const { session } = CreateSessionResponse.parse(await created.json());
        // Only a command in the sandbox can find this out.
        const token = crypto.randomUUID();
        assert.equal((await sandboxRun(session.workspace.id, `printf %s ${token} > live-check.txt`)).code, 0);
        const image = crypto.randomUUID();

        const uploaded = await fetch(new URL(`/v1/sessions/${session.id}/attachments/${image}`, rig.base()), {
          method: 'PUT',
          headers: { Authorization: headers.Authorization, 'Content-Type': 'image/png' },
          body: solidPng(64, 64, [220, 20, 20]),
        });

        assert.equal(uploaded.status, 201);

        await rig.accepted(
          await rig.api(rig.conversation(session.id) + '/messages', {
            operationId: crypto.randomUUID(),
            text: 'Run `cat live-check.txt` with your bash tool. Then reply with its exact output and the color of this image, in one line.',
            attachments: [image],
          }),
        );

        const done = await rig.settled(session.id);
        assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));
        const { entries } = await rig.history(session.id);
        assert.ok(entries.some((entry) => entry.kind === 'tool' && entry.name === 'bash'));

        const said = entries
          .flatMap((entry) => (entry.kind === 'message' && entry.role === 'assistant' ? entry.content : []))
          .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
          .join('\n');

        assert.match(said, new RegExp(token));
        assert.match(said, /red/i);
        assert.ok(done.usage.cost.total > 0);
      } finally {
        await rig.close();
      }
    },
  );

  test(
    `${provider}: the title model names a request in one short line`,
    { skip: !key, timeout: 120_000 },
    async (t) => {
      const operationId = crypto.randomUUID();
      const provisional = 'hey so the session list';
      const store = storedSession(fakeSession({ title: provisional, titleFrom: operationId }));
      registerRepo(store, 'https://github.com/sudoanmol/cloud-swe', 'cloud-swe', 0);

      store.admitMessage(
        MessageOperation.parse({
          request: { operationId, text: REQUEST, mode: 'reject' },
          receipt: {
            operationId,
            sessionId: store.id,
            conversationId: '1',
            runId: crypto.randomUUID(),
            action: 'submit_message',
            status: 'accepted',
            acceptedAt: new Date().toISOString(),
          },
          state: 'accepted',
        }),
      );

      const models = sessionModels({ modelKey: (asked) => (asked === provider ? key : undefined) }, () =>
        Promise.reject(new Error('no images in a title request')),
      );

      await writeTitle({
        env: readEnv({ ...settings, ...DOCKER, DATA_DIR: 'unused' }),
        store,
        models,
        provider,
        changed: () => {},
      });

      const { title, titleFrom } = store.requireSession();
      assert.ok(title);
      // The title itself, in the run's output: the assertions can't judge whether it reads well.
      t.diagnostic(`title: ${title}`);
      assert.notEqual(title, provisional, 'the model replaced the provisional title');
      assert.equal(titleFrom, null);
      assert.ok(title.length <= SESSION_TITLE_LIMIT, title);
      assert.equal(title.includes('\n'), false);
      assert.doesNotMatch(title, /cloud-swe|sudoanmol/i, 'no repository name');
      assert.doesNotMatch(title, /\bPR\b|pull request/i, 'no incidental instruction');
    },
  );
}

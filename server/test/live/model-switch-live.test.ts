import assert from 'node:assert/strict';
import test from 'node:test';

import { CreateSessionResponse } from '@cloud-swe/protocol';

import { realPng } from '../support/images.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { headers } from '../support/rig.ts';
import { sandboxRun } from '../support/sandbox-reader.ts';
import { realFetch } from '../support/server.ts';

// `bun run test` passes a provider's key to the tests only when its flag is on, so this runs with --anthropic --google.
const { ANTHROPIC_API_KEY = '', GEMINI_API_KEY = '' } = process.env;

const CLAUDE = { provider: 'anthropic', id: 'claude-sonnet-5-6', effort: 'high' } as const;
const GEMINI = { provider: 'google', id: 'gemini-4-neon', effort: 'high' } as const;

test(
  'a chat goes from Claude to Gemini and back, and each reads what the other did',
  { skip: !ANTHROPIC_API_KEY || !GEMINI_API_KEY, timeout: 600_000 },
  async (t) => {
    await using rig = await lifecycleRig({ ANTHROPIC_API_KEY, GEMINI_API_KEY });
    rig.setIntercept(({ host }, forward) => (host === 'generativelanguage.googleapis.com' ? forward() : undefined));
    rig.setAnswer((body, request) =>
      realFetch(request.url, { method: request.method, headers: request.headers, body, signal: request.signal }),
    );

    const created = await rig.api('/v1/sessions', { operationId: crypto.randomUUID(), model: CLAUDE });
    assert.equal(created.status, 201, await created.clone().text());
    const { session } = CreateSessionResponse.parse(await created.json());
    await rig.services().workspaces.idle();

    // Only commands in the sandbox can find these out.
    const tokens = ['one', 'two', 'three', 'four'].map((name) => ({ name, value: crypto.randomUUID() }));
    const files = tokens.map(({ name, value }) => `printf %s ${value} > ${name}.txt`).join(' && ');
    assert.equal((await sandboxRun(session.workspace.id, files)).code, 0);

    const image = crypto.randomUUID();
    const uploaded = await fetch(new URL(`/v1/sessions/${session.id}/attachments/${image}`, rig.base()), {
      method: 'PUT',
      headers: { Authorization: headers.Authorization, 'Content-Type': 'image/png' },
      body: realPng(64, 64, [220, 20, 20]),
    });
    assert.equal(uploaded.status, 201);

    /** Sends a message, and gives back what was said and used in the run it started. */
    const ask = async (text: string, attachments: string[] = []) => {
      const before = await rig.history(session.id);
      const { usage } = await rig.session(session.id);
      await rig.accepted(await rig.submit(session.id, { text, attachments }));
      const done = await rig.settled(session.id);
      assert.equal(done.run.kind, 'completed', JSON.stringify(done.run));

      const entries = (await rig.history(session.id)).entries.slice(before.entries.length);
      const said = entries
        .flatMap((entry) => (entry.kind === 'message' && entry.role === 'assistant' ? entry.content : []))
        .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
        .join('\n');
      const spent = {
        input: done.usage.input - usage.input,
        cacheRead: done.usage.cacheRead - usage.cacheRead,
        cacheWrite: done.usage.cacheWrite - usage.cacheWrite,
        cost: done.usage.cost.total - usage.cost.total,
      };
      t.diagnostic(`${done.model.id}: ${JSON.stringify(spent)} ${JSON.stringify(said)}`);

      return { said, spent, tools: entries.filter((entry) => entry.kind === 'tool').length };
    };

    const [one, two, three, four] = tokens.map(({ value }) => new RegExp(value));
    assert.ok(one && two && three && four);

    const first = await ask(
      'Run `cat one.txt` and `cat two.txt` with your bash tool, as two calls at once. Then reply with only the content of one.txt.',
      [image],
    );
    assert.match(first.said, one);
    assert.equal(first.tools, 2);

    await rig.update(session.id, { model: GEMINI });
    const second = await ask(
      'Without running it again: what did `cat two.txt` print, and what color was my image? Then run `cat three.txt` with your bash tool and reply with its content too.',
    );
    assert.match(second.said, two);
    assert.match(second.said, /red/i);
    assert.match(second.said, three);
    assert.equal(second.tools, 1);

    await rig.update(session.id, { model: CLAUDE });
    const third = await ask(
      'Run `cat four.txt` with your bash tool. Then reply with the contents of all four files, one per line. Run nothing else.',
    );
    for (const token of [one, two, three, four]) assert.match(third.said, token);
    assert.equal(third.tools, 1);
    assert.ok(second.spent.cost > 0, 'Gemini was billed');
  },
);

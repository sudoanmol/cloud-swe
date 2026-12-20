/**
 * Path: server/test/project-context.test.ts
 * Used by: bun run test.
 * Purpose: The base repository's AGENTS.md or CLAUDE.md files reach the model's prompt as Pi's coding agent finds and shows them, follow the agent's edits, survive a failed read and leave when the files go.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import { lifecycleRig } from './lifecycle-rig.ts';
import { modelAnswer } from './model-answer.ts';
import { type Call, model, sandboxRun, waitFor } from './rig.ts';

const Block = z.object({ text: z.string().optional() });

// pi-ai sends a later change to the prompt as a message with the role `system`.
const ModelRequest = z.object({
  system: z.array(Block).default([]),
  messages: z.array(z.object({ content: z.union([z.string().transform((text) => [{ text }]), z.array(Block)]) })),
});

/** Every text block of a model request in order: the system prompt, the messages and the prompt's later updates. */
function texts(body: string): string {
  const { system, messages } = ModelRequest.parse(JSON.parse(body));

  return [...system, ...messages.flatMap(({ content }) => content)]
    .flatMap(({ text }) => (text === undefined ? [] : [text]))
    .join('\n');
}

const count = (text: string, part: string) => text.split(part).length - 1;

test(
  "the base repository's context files reach the prompt as Pi's coding agent finds them",
  { timeout: 120_000 },
  async () => {
    const rig = await lifecycleRig();
    // Each file's text ends in its own ID, so an assertion can tell them apart.
    const workspaceRules = crypto.randomUUID();
    const repoRules = crypto.randomUUID();
    const shadowed = crypto.randomUUID();
    const nested = crypto.randomUUID();
    const edited = crypto.randomUUID();

    const calls: Call[][] = [
      [{ id: 'edit', name: 'bash', arguments: { command: `printf '%s\\n' 'repo rules ${edited}' > repo/AGENTS.md` } }],
    ];

    let failRead = false;
    rig.setAnswer(() => modelAnswer(model.id, calls.shift() ?? []));

    rig.setIntercept(({ path, body }) =>
      failRead && path.endsWith('/exec') && body.includes('AGENTS.override.md')
        ? new Response(null, { status: 500 })
        : undefined,
    );

    try {
      const session = await rig.create();
      const box = session.workspace.id;

      await waitFor(
        () => rig.boxState(box),
        (state) => state === 'running',
      );

      const written = await sandboxRun(
        box,
        [
          'mkdir -p repo/sub',
          `printf '%s\\n' 'workspace rules ${workspaceRules}' > CLAUDE.md`,
          `printf '%s\\n' 'repo rules ${repoRules}' > repo/AGENTS.md`,
          `printf '%s\\n' 'claude rules ${shadowed}' > repo/CLAUDE.md`,
          `printf '%s\\n' 'nested rules ${nested}' > repo/sub/AGENTS.md`,
        ].join(' && '),
      );

      assert.equal(written.code, 0, written.output);
      const workdir = (await sandboxRun(box, 'pwd')).output.trim();

      const registered = await rig.api(`/test/sessions/${session.id}/repo`, {
        url: 'https://github.com/octo/repo',
        path: 'repo',
      });

      assert.equal(registered.status, 204);

      const send = async (text: string) => {
        const { runId } = await rig.accepted(await rig.send(session.id, text));

        const ended = await waitFor(
          () => rig.session(session.id),
          ({ run }) => run.kind !== 'idle' && run.runId === runId && run.kind !== 'running',
        );

        assert.equal(ended.run.kind, 'completed', JSON.stringify(ended.run));

        return texts(rig.bodies.at(-1) ?? '');
      };

      const last = await send('first');
      const [first = ''] = rig.bodies.map(texts);

      // Root first; in each folder AGENTS.md wins over CLAUDE.md; a folder below the repository is not read.
      assert.ok(
        first.includes(
          [
            '<project_context>',
            'Project-specific instructions and guidelines:',
            '',
            `<project_instructions path="${workdir}/CLAUDE.md">`,
            `workspace rules ${workspaceRules}`,
            '',
            '</project_instructions>',
            '',
            `<project_instructions path="${workdir}/repo/AGENTS.md">`,
            `repo rules ${repoRules}`,
            '',
            '</project_instructions>',
            '</project_context>',
          ].join('\n'),
        ),
        first,
      );

      assert.ok(!first.includes(shadowed) && !first.includes(nested), first);
      // The agent's edit reaches the next request of the same run, as an update to the section.
      assert.match(last, /Updated system prompt section "project_context"/);
      assert.ok(last.includes(`repo rules ${edited}`), last);

      // A failed read keeps what the model has: the section is neither taken away nor sent again.
      failRead = true;
      assert.ok(!(await send('second')).includes('Removed system prompt section'));
      failRead = false;
      assert.equal(count(await send('third'), `repo rules ${edited}`), 1);

      // With AGENTS.md gone, the folder's CLAUDE.md stands in; with none left, the section goes.
      assert.equal((await sandboxRun(box, 'rm CLAUDE.md repo/AGENTS.md')).code, 0);
      const fallback = await send('fourth');
      assert.ok(fallback.includes(`<project_instructions path="${workdir}/repo/CLAUDE.md">`), fallback);
      assert.ok(fallback.includes(`claude rules ${shadowed}`), fallback);

      assert.equal((await sandboxRun(box, 'rm repo/CLAUDE.md')).code, 0);
      assert.match(await send('fifth'), /Removed system prompt section "project_context"\./);
    } finally {
      await rig.close();
    }
  },
);

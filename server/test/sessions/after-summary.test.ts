import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelProvider } from '@cloud-swe/protocol';

import { baseRepo } from '../support/fakes.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { breaksAt, FAKE_KEYS, PAYERS, TOKENS } from '../support/prompt-cache.ts';
import { isSubagents } from '../support/provider-request.ts';
import { answering, type Asked, type Said } from '../support/providers.ts';
import { call, type Call, waitFor } from '../support/rig.ts';

const FIRST = 'Never push to main. Add a dark mode.';
const INSTRUCTIONS = /<project_instructions path=\\"app\/AGENTS\.md\\">\\n(.*?)\\n<\/project_instructions>/g;

/** The texts of the repository's `AGENTS.md` that a request holds, oldest first. */
const instructions = (body: string) => [...body.matchAll(INSTRUCTIONS)].map(([, text]) => text);

for (const provider of ModelProvider.options)
  test(`after a summary the agent at ${provider} has the person's words, what still runs and AGENTS.md as it is now`, async () => {
    await using rig = await lifecycleRig(FAKE_KEYS);
    await rig.services().credentials.signIn(TOKENS);
    const asked: Asked[] = [];
    const subagents: string[] = [];
    const gate = Promise.withResolvers<void>();
    let script: Call[] = [];
    let tokens: number | undefined;
    let summaries = 0;
    const sessions = new Set<string | null>();

    const world = answering(async (request): Promise<Said> => {
      if (request.body.includes('structured context checkpoint summary')) {
        summaries++;
        sessions.add(request.session);

        return { text: '## Goal\nDark mode.\n\n## Next Steps\n1. Test it.' };
      }

      if (isSubagents(request.body)) {
        subagents.push(request.body);
        await gate.promise;

        return { text: 'All good' };
      }

      asked.push(request);
      sessions.add(request.session);
      const calls = script;
      script = [];

      return { text: 'Test answer', calls, tokens };
    });

    rig.setAnswer(world.answer);
    const { id } = await rig.create();
    await rig.update(id, { title: 'Named', model: PAYERS[provider].model });
    const store = rig.store(id);
    store.saveRepos(baseRepo('https://github.com/octo/app', 'app'));

    const run = async (text: string, ...calls: Call[]) => {
      script = calls;
      const before = asked.length;
      await rig.accepted(await rig.submit(id, { text }));
      await waitFor(
        () => rig.session(id),
        ({ run: { kind } }) => asked.length > before && ['completed', 'waiting', 'failed'].includes(kind),
      );
    };

    const agents = (text: string) => rig.bash(`mkdir -p app && cd app && git init -q; printf '${text}' > AGENTS.md`);
    const delegate = (title: string) =>
      call('delegate_task', { title, task: 'Review the colours', isolation: 'shared' });

    await run(FIRST, agents('Use tabs.'));
    await run('Look around', rig.bash('ls app'));
    await waitFor(() => store.guidance().app);
    await run('Go on');
    assert.deepEqual(instructions(asked.at(-1)?.body ?? ''), ['Use tabs.']);

    // A subagent that starts now gets the file as it is now.
    await run('Get help', agents('Use spaces.'));
    await run('Get help now', delegate('Reviewer'));
    assert.deepEqual(instructions(await waitFor(() => subagents[0])), ['Use spaces.']);
    await run('Start the server', call('bash', { command: 'echo up; sleep 600', background: true }));

    await run('Change the rules', agents('Use two spaces.'));
    // More than a summary keeps as it is, and then an answer that fills the model's window.
    for (let part = 1; part <= 6; part++) await run(`Log ${part}: ${'lorem '.repeat(10_000)}`);
    tokens = 390_000;
    await run('Read it');
    tokens = undefined;
    await run('Now test it');
    assert.equal(summaries, 1);

    const after = asked.at(-1);
    assert.ok(after);
    assert.match(after.body, /Test it\./);
    assert.match(after.body, new RegExp(FIRST));
    assert.deepEqual(instructions(after.body), ['Use two spaces.']);
    assert.match(after.body, /Background command [0-9a-f-]+, running since \S+: echo up; sleep 600/);
    assert.match(after.body, /Subagent [0-9a-f-]+ \(\\"Reviewer\\"\), at work/);

    // None of it changes in the requests that follow, or the prompt cache would be lost.
    await run('And once more', agents('Use three spaces.'));
    await run('Go on');
    const [, ...later] = asked.slice(asked.indexOf(after));
    assert.equal(later.length, 3);
    later.reduce((before, request) => (assert.equal(breaksAt(before, request), undefined), request), after);
    assert.deepEqual(world.refused, []);
    // The answers and the summary are of one conversation to OpenCode, or its cache would miss them.
    assert.deepEqual([...sessions], [provider.startsWith('opencode') ? id : null]);

    gate.resolve();
  });

import assert from 'node:assert/strict';
import test from 'node:test';

import { baseRepo } from '../support/fakes.ts';
import { lifecycleRig } from '../support/lifecycle-rig.ts';
import { modelAnswer } from '../support/model-answer.ts';
import { breaksAt } from '../support/prompt-cache.ts';
import { isSubagents } from '../support/provider-request.ts';
import { call, type Call, model, waitFor } from '../support/rig.ts';

const FIRST = 'Never push to main. Add a dark mode.';
const INSTRUCTIONS = /<project_instructions path=\\"app\/AGENTS\.md\\">\\n(.*?)\\n<\/project_instructions>/g;

/** The texts of the repository's `AGENTS.md` that a request holds, oldest first. */
const instructions = (body: string) => [...body.matchAll(INSTRUCTIONS)].map(([, text]) => text);

test("after a summary the agent has the person's words, what still runs and AGENTS.md as it is now", async () => {
  await using rig = await lifecycleRig();
  const asked: string[] = [];
  const subagents: string[] = [];
  const gate = Promise.withResolvers<void>();
  let script: Call[] = [];
  let inputTokens = 3;
  let summaries = 0;

  rig.setAnswer(async (body) => {
    if (body.includes('structured context checkpoint summary')) {
      summaries++;

      return modelAnswer(model.id, [], { text: '## Goal\nDark mode.\n\n## Next Steps\n1. Test it.' });
    }

    if (isSubagents(body)) {
      subagents.push(body);
      await gate.promise;

      return modelAnswer(model.id, [], { text: 'All good' });
    }

    asked.push(body);
    const calls = script;
    script = [];

    return modelAnswer(model.id, calls, { inputTokens });
  });

  const { id } = await rig.create();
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
  const delegate = (title: string) => call('delegate_task', { title, task: 'Review the colours', isolation: 'shared' });

  await run(FIRST, agents('Use tabs.'));
  await run('Look around', rig.bash('ls app'));
  await waitFor(() => store.guidance().app);
  await run('Go on');
  assert.deepEqual(instructions(asked.at(-1) ?? ''), ['Use tabs.']);

  // A subagent that starts now gets the file as it is now.
  await run('Get help', agents('Use spaces.'));
  await run('Get help now', delegate('Reviewer'));
  assert.deepEqual(instructions(await waitFor(() => subagents[0])), ['Use spaces.']);
  await run('Start the server', call('bash', { command: 'echo up; sleep 600', background: true }));

  await run('Change the rules', agents('Use two spaces.'));
  // More than a summary keeps as it is, and then an answer that fills the model's window.
  for (let part = 1; part <= 6; part++) await run(`Log ${part}: ${'lorem '.repeat(10_000)}`);
  inputTokens = 390_000;
  await run('Read it');
  inputTokens = 3;
  await run('Now test it');
  assert.equal(summaries, 1);

  const after = asked.at(-1) ?? '';
  assert.match(after, /Test it\./);
  assert.match(after, new RegExp(FIRST));
  assert.deepEqual(instructions(after), ['Use two spaces.']);
  assert.match(after, /Background command [0-9a-f-]+, running since \S+: echo up; sleep 600/);
  assert.match(after, /Subagent [0-9a-f-]+ \(\\"Reviewer\\"\), at work/);

  // None of it changes in the requests that follow, or the prompt cache would be lost.
  await run('And once more', agents('Use three spaces.'));
  await run('Go on');
  const [, ...later] = asked.slice(asked.indexOf(after));
  assert.equal(later.length, 3);
  later.reduce((before, body) => (assert.equal(breaksAt('anthropic', before, body), undefined), body), after);

  gate.resolve();
});

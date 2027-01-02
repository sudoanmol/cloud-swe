// The server as it runs, on an empty data folder that goes with it, for the web app's browser tests (web/playwright.config.ts). It reaches nothing outside this
// machine: GitHub and the model are answered here, and there is no sandbox.

import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeGitHub } from './github-fake.ts';
import { modelAnswer, streamedAnswer, titleAnswer, titledMessage } from './model-answer.ts';
import { providerOf } from './providers.ts';
import { call, model } from './rig.ts';
import { answerFetch, start } from './server.ts';

const PORT = process.env.PORT ?? '';
const WORDS = 'This answer comes a word at a time, so that a test can see it on its way and stop it. '.repeat(20);

/** One pixel. */
const AVATAR = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const ANSWERS: Record<string, () => Response> = {
  'https://github.com/login/oauth/access_token': () => Response.json({ access_token: 'user', token_type: 'bearer' }),
  'https://api.github.com/user': () => Response.json({ id: 42, login: 'octo', name: 'Octo Cat' }),
  'https://avatars.githubusercontent.com/u/42?s=96&v=4': () =>
    new Response(AVATAR, { headers: { 'Content-Type': 'image/png' } }),
  'https://api.anthropic.com/v1/models?limit=1000': () =>
    Response.json({
      data: [
        { id: 'claude-opus-5-6', created_at: '2026-12-21T00:00:00Z' },
        { id: 'claude-sonnet-5-6', created_at: '2026-12-20T00:00:00Z' },
        { id: 'claude-haiku-5-5', created_at: '2026-10-07T00:00:00Z' },
      ],
    }),
};

const QUESTION = {
  questions: [
    {
      question: 'Which database should it use?',
      header: 'Database',
      options: [
        { label: 'SQLite', description: 'One file, nothing to run' },
        { label: 'Postgres', description: 'A server of its own' },
      ],
    },
  ],
};

/** What an agent's long answers are made of. */
const REPORT = `## What changed

The webhook retries **three times** now, and the fourth failure lands in [the dead letters](https://example.com).

| Attempt | Delay | Share |
| --- | ---: | ---: |
| 1 | 0 s | 91% |
| 2 | 30 s | 6% |
| 3 | 5 min | 2% |

- \`src/webhooks/deliver.ts\` decides when to try again
- \`src/webhooks/queue.ts\` keeps what waits
- Nothing else changed

\`\`\`ts
${Array.from({ length: 24 }, (_, at) => `export const step${at} = async (queue: Queue) => queue.take({ attempt: ${at}, limit: 10 });`).join('\n')}
\`\`\`

${'It holds the lock for as long as one delivery takes, and gives it back when the process ends. '.repeat(4)}
`;

const PAGE = { title: 'Deliveries by attempt', html: '<h2>Nine in ten</h2><div style="height: 300px"></div>' };

/** What the agent does depends on what the conversation has last: words to ask, to show a page, to take a while or to take long, or none. */
function answerModel(body: string): Response {
  const titled = titledMessage(body);
  if (titled !== undefined) return titleAnswer(titled);
  const messages = JSON.stringify(JSON.parse(body).messages);
  const cues = [
    'ask me',
    'show me',
    'take a while',
    'take long',
    'report at once',
    'report slowly',
    'tool_result',
    'All done',
    'User has answered',
  ];
  const last = cues.map((cue) => ({ cue, at: messages.lastIndexOf(cue) })).sort((a, b) => b.at - a.at)[0];
  const cue = last && last.at >= 0 ? last.cue : undefined;
  const hasShown = messages.lastIndexOf('show_html') > messages.lastIndexOf('ask_user_question');
  if (cue === 'tool_result')
    return modelAnswer(model.id, [], { text: hasShown ? 'There it is.' : 'I asked, and wait for you.' });
  if (cue === 'ask me') return modelAnswer(model.id, [call('ask_user_question', QUESTION)], { text: 'One thing.' });
  if (cue === 'show me') return modelAnswer(model.id, [call('show_html', PAGE)]);
  if (cue === 'report at once') return modelAnswer(model.id, [], { text: REPORT, inputTokens: 92_000 });
  if (cue === 'report slowly') return streamedAnswer(model.id, `${REPORT}${REPORT}`.split(/(?<= )/), 15);
  if (cue === 'take a while') return streamedAnswer(model.id, WORDS.split(/(?<= )/).slice(0, 60), 60);
  if (cue === 'take long') return streamedAnswer(model.id, WORDS.split(/(?<= )/), 60);

  return modelAnswer(model.id, [], { text: 'All done.' });
}

const github = await FakeGitHub.create();
await github.repo('octo', 'payments-api', { private: true, pushedAt: '2026-12-30T09:00:00Z' });
await github.repo('octo', 'website', { pushedAt: '2026-12-28T09:00:00Z' });
await github.repo('octo', 'dotfiles', { pushedAt: '2026-11-02T09:00:00Z' });
github.branches.push('main', 'fix/webhooks', 'release-2');

answerFetch(async (request) => {
  const known = ANSWERS[request.url]?.();
  if (known) return known;
  if (providerOf(request)) return answerModel(await request.text());

  return request.url.startsWith('https://api.github.com/') ? github.handle(request) : undefined;
});

const folder = await mkdtemp(join(tmpdir(), 'cloud-swe-e2e-'));

process.on('exit', () => {
  for (const path of [folder, github.root]) rmSync(path, { recursive: true, force: true });
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit());

start(folder, {
  ...github.appSettings,
  APP_URL: `http://localhost:${PORT}`,
  PORT,
  ANTHROPIC_API_KEY: 'none',
  // Nothing listens there; report unreachable promptly so browser tests don't wait out the 5 s landing grace.
  DOCKER_SANDBOX_URL: 'http://127.0.0.1:9',
  DOCKER_SANDBOX_TOKEN: 'none',
  SANDBOX_LANDING_MS: '100',
});

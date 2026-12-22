/**
 * Path: server/src/sessions/title.ts
 * Used by: server/src/sessions/controller.ts.
 * Purpose: A session's title from a model: one request to a small model of the session's provider about the first user message, made beside the run, whose answer replaces the provisional first-line title unless a rename came first.
 */

import { type ModelProvider, SESSION_TITLE_LIMIT } from '@cloud-swe/protocol';
import { repoName } from '@cloud-swe/protocol/git';
import type { AssistantMessage, StreamOptions } from '@earendil-works/pi-ai';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { logEvent } from '../errors.ts';
import { titlePrompt } from '../prompts/index.ts';
import type { SessionStore } from '../session-store.ts';
import type { sessionModels } from './models.ts';

/** Each provider's title model: small and quick. A session is titled by the provider it runs on, whose key is there. */
const TITLE_MODELS = {
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-helium',
  openai: 'gpt-6-luna',
} as const satisfies Record<ModelProvider, string>;

// Enough thinking to find the subject under a long request.
const TITLE_EFFORT = 'medium';

// The model reads at most this much of the message, as T3 Code does; a title needs the start, not every detail.
export const TITLE_INPUT_LIMIT = 8_000;

// Cuts count UTF-16 units, so one can split an emoji; a lone high surrogate left at the end is dropped.
const LONE_HIGH = /[\uD800-\uDBFF]$/;

// Room for medium thinking and a short answer. A cut-off answer is a failure, like any other.
const TITLE_MAX_TOKENS = 8_000;

const TitleAnswer = z.object({ title: z.string() });

// The answer is JSON with one field: asked for plain text, the model sometimes writes its reasoning before the title.
const SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false,
};

const Part = z.looseObject({}).optional();

/**
 * Pi's request with the answer's format added: Pi has no option of its own for it, and each provider names it
 * differently, beside settings Pi made.
 */
const WITH_FORMAT = {
  anthropic: (payload) => {
    const request = z.looseObject({ output_config: Part }).parse(payload);

    return { ...request, output_config: { ...request.output_config, format: { type: 'json_schema', schema: SCHEMA } } };
  },
  google: (payload) => {
    const request = z.looseObject({ config: Part }).parse(payload);
    const format = { responseMimeType: 'application/json', responseJsonSchema: SCHEMA };

    return { ...request, config: { ...request.config, ...format } };
  },
  openai: (payload) => {
    const request = z.looseObject({ text: Part }).parse(payload);
    const format = { type: 'json_schema', name: 'title', strict: true, schema: SCHEMA };

    return { ...request, text: { ...request.text, format } };
  },
} as const satisfies Record<ModelProvider, NonNullable<StreamOptions['onPayload']>>;

export type TitleHost = {
  env: Env;
  store: SessionStore;
  models: ReturnType<typeof sessionModels>;
  /** The provider the session's active conversation runs on. */
  provider: ModelProvider;
  /** Tells open streams and the list about the new title. */
  changed: () => void;
};

/** What the model reads: the repository to leave out, then the message as material, cut to TITLE_INPUT_LIMIT. */
export function titleRequest(text: string, repository: string | undefined): string {
  const cut = text.length > TITLE_INPUT_LIMIT;
  const kept = cut ? text.slice(0, TITLE_INPUT_LIMIT).replace(LONE_HIGH, '') : text;
  const message = cut ? kept + '\n[The rest of the message is cut]' : text;
  const named = repository ? `Repository: ${repository} (leave it out of the title)` : 'Repository: none';

  return `${named}\n\n<message>\n${message}\n</message>`;
}

const LABEL = /^(?:title|chat title)\s*[:：-]\s*/i;
const WRAPPING = /^["'“”‘’`*_]+|["'“”‘’`*_]+$/g;
const TRAILING = /[\s.!?,;:…。]+$/;

/** The model's title made fit to store: its first line, without a label, quotes or end punctuation, within the limit. */
export function cleanTitle(answer: string): string | undefined {
  const line = answer
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);

  if (!line) return undefined;
  let bare = line.replace(LABEL, '').replace(/\s+/g, ' ');

  // Quotes and end punctuation can nest either way round, as in `"Title."` or `“Title”…`.
  for (let previous = ''; previous !== bare;) {
    previous = bare;
    bare = bare.replace(WRAPPING, '').replace(TRAILING, '').trim();
  }

  if (bare.length <= SESSION_TITLE_LIMIT) return bare || undefined;
  const cut = bare.slice(0, SESSION_TITLE_LIMIT).replace(LONE_HIGH, '');
  const space = cut.lastIndexOf(' ');

  // Words cut at the limit can leave only end punctuation, which is no title.
  return (space > SESSION_TITLE_LIMIT / 2 ? cut.slice(0, space) : cut).replace(TRAILING, '') || undefined;
}

const answerText = (message: AssistantMessage) =>
  message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');

/**
 * Asks the title model about the session's first user message while its title is still provisional, and stores the
 * answer the way a rename does unless a rename landed first. Never throws, never touches the run: any failure keeps
 * the provisional title, so the next user message tries again, and is logged as a fixed reason with no model text.
 */
export async function writeTitle(host: TitleHost): Promise<void> {
  const { store, models, provider } = host;
  const fail = (reason: string) => logEvent('Session title not written', { reason, sessionId: store.id });

  try {
    const from = store.session()?.titleFrom;

    if (!from) return;
    const message = store.message(from);
    const model = models.getModel(provider, TITLE_MODELS[provider]);

    if (!message || !model) return fail(message ? 'no_model' : 'no_message');
    const base = store.repos().find((repo) => repo.base);

    const answer = await models.completeSimple(
      model,
      {
        systemPrompt: titlePrompt,
        messages: [
          {
            role: 'user',
            content: titleRequest(message.request.text, base && repoName(base.url)),
            timestamp: Date.now(),
          },
        ],
      },
      {
        reasoning: TITLE_EFFORT,
        maxTokens: TITLE_MAX_TOKENS,
        signal: AbortSignal.timeout(host.env.TITLE_TIMEOUT_MS),
        onPayload: WITH_FORMAT[provider],
      },
    );

    if (answer.stopReason !== 'stop') return fail(answer.stopReason);
    const title = cleanTitle(TitleAnswer.parse(JSON.parse(answerText(answer))).title);

    if (!title) return fail('unusable_answer');

    if (store.nameSession(from, title)) host.changed();
  } catch (error) {
    fail(error instanceof Error ? error.name : 'thrown');
  }
}

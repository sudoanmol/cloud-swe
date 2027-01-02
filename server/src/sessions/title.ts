import { type ModelProvider, SESSION_TITLE_LIMIT } from '@cloud-swe/protocol';
import { repoName } from '@cloud-swe/protocol/git';
import type { Api, StreamOptions } from '@earendil-works/pi-ai';
import { getOpenCodeSessionHeaders } from '@earendil-works/pi-ai/utils/identity';
import { z } from 'zod';

import type { Env } from '../env.ts';
import { saidOrNamed } from '../harness/attached.ts';
import { messageText } from '../harness/entries.ts';
import type { Inputs } from '../harness/inputs.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { timeoutSignal } from '../lib/concurrency.ts';
import { logEvent } from '../lib/errors.ts';
import { redactSecrets } from '../lib/redact.ts';
import { cutText } from '../lib/text.ts';
import { titlePrompt } from '../prompts/index.ts';
import type { sessionModels } from './pi-models.ts';

/** Each provider's title model: small and quick. A session is titled by the provider it runs on, which pays for it. */
const TITLE_MODELS = {
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-helium',
  openai: 'gpt-6-luna',
  chatgpt: 'gpt-6-luna',
  opencode: 'claude-haiku-5-5',
  'opencode-go': 'claude-haiku-5-5',
} as const satisfies Record<ModelProvider, string>;

// Enough thinking to find the subject under a long request.
const TITLE_EFFORT = 'medium';

// The model reads at most this much of the message, as T3 Code does; a title needs the start, not every detail.
export const TITLE_INPUT_LIMIT = 8_000;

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
 * pi-ai's request with the answer's format added: it has no option of its own for it, and each API names it differently,
 * beside settings pi-ai made.
 */
const WITH_FORMAT: Partial<Record<Api, NonNullable<StreamOptions['onPayload']>>> = {
  'anthropic-messages': (payload) => {
    const request = z.looseObject({ output_config: Part }).parse(payload);

    return { ...request, output_config: { ...request.output_config, format: { type: 'json_schema', schema: SCHEMA } } };
  },
  'google-generative-ai': (payload) => {
    const request = z.looseObject({ config: Part }).parse(payload);
    const format = { responseMimeType: 'application/json', responseJsonSchema: SCHEMA };

    return { ...request, config: { ...request.config, ...format } };
  },
  'openai-responses': (payload) => {
    const request = z.looseObject({ text: Part }).parse(payload);
    const format = { type: 'json_schema', name: 'title', strict: true, schema: SCHEMA };

    return { ...request, text: { ...request.text, format } };
  },
};

export type TitleHost = {
  env: Env;
  store: SessionStore;
  inputs: Inputs;
  models: ReturnType<typeof sessionModels>;
  /** Every value the server knows that no title may hold. */
  secrets: () => string[];
  /** The provider the session's active conversation runs on. */
  provider: ModelProvider;
  /** Tells open streams and the list about the new title. */
  changed: () => void;
};

/** What the model reads: the repository to leave out, then the message as material, cut to TITLE_INPUT_LIMIT. */
export function titleRequest(text: string, repository: string | undefined): string {
  const cut = text.length > TITLE_INPUT_LIMIT;
  const message = cut ? cutText(text, TITLE_INPUT_LIMIT) + '\n[The rest of the message is cut]' : text;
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
  const cut = cutText(bare, SESSION_TITLE_LIMIT);
  const space = cut.lastIndexOf(' ');

  // Words cut at the limit can leave only end punctuation, which is no title.
  return (space > SESSION_TITLE_LIMIT / 2 ? cut.slice(0, space) : cut).replace(TRAILING, '') || undefined;
}

/**
 * Asks the title model about the session's first user message while its title is still provisional, and stores the
 * answer the way a rename does unless a rename landed first. Never throws, never touches the run: any failure keeps
 * the provisional title, so the next user message tries again, and is logged as a fixed reason with no model text.
 */
export async function writeTitle(host: TitleHost): Promise<void> {
  const { store, inputs, models, provider } = host;
  const fail = (reason: string) => logEvent('Title not written', { chat: store.id, reason }, 'warn');

  try {
    const from = store.session()?.titleFrom;

    if (!from) return;
    const message = inputs.find(from);
    const model = models.getModel(provider, TITLE_MODELS[provider]);

    if (!message || !model) return fail(message ? 'no_model' : 'no_message');
    const { baseUrl } = store.repos();

    const answer = await models.completeSimple(
      model,
      {
        systemPrompt: titlePrompt,
        messages: [
          {
            role: 'user',
            content: titleRequest(saidOrNamed(message), baseUrl === null ? undefined : repoName(baseUrl)),
            timestamp: Date.now(),
          },
        ],
      },
      {
        reasoning: TITLE_EFFORT,
        maxTokens: TITLE_MAX_TOKENS,
        signal: timeoutSignal(host.env.TITLE_TIMEOUT_MS),
        onPayload: WITH_FORMAT[model.api],
        // Undefined elsewhere. pi-ai adds it to the requests of a chat, and this one isn't told to be of any.
        headers: getOpenCodeSessionHeaders(model, store.id),
      },
    );

    if (answer.stopReason !== 'stop') return fail(answer.stopReason);
    const written = TitleAnswer.parse(JSON.parse(messageText(answer.content))).title;
    const title = cleanTitle(redactSecrets(written, host.secrets()));

    if (!title) return fail('unusable_answer');

    if (store.nameSession(from, title)) host.changed();
  } catch (error) {
    fail(error instanceof Error ? error.name : 'thrown');
  }
}

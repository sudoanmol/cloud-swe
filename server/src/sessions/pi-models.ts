import {
  type ModelChoice,
  ModelProvider,
  type RunFailureCode,
  type SessionUsage,
  ThinkingEffort,
} from '@cloud-swe/protocol';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  CredentialStore,
  Model,
  StreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import { createModels, type Provider } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import type { Conversation } from '@earendil-works/pi-durable';

import type { Credentials } from '../account/credentials.ts';
import { nearestEffort, PROVIDERS } from '../account/models.ts';
import type { LocalPiHarness } from '../core/pi-harness.ts';
import type { ToolHost } from '../core/tool-host.ts';
import type { ModelImage } from '../images/attachments.ts';
import { withImages } from '../images/image-refs.ts';
import { failure, type Result, success } from '../lib/errors.ts';
import type { SessionCreation } from '../sandboxes/store.ts';
import type { SessionTrace } from '../telemetry.ts';
import { failureMessage } from './failures.ts';

// How each provider says it declined a request, as Pi words it: Anthropic, then Google, then OpenAI.
const REFUSED =
  /usage policy|refused to complete|stopped with: (?:sensitive|safety|prohibited_content|blocklist|spii|recitation)|prompt (?:was )?blocked|content_filter|content.?policy/i;

/** Only Pi's verdicts decide retry and overflow; the patterns just name the category for the client. */
export function classifyProviderError(message: AssistantMessage): RunFailureCode {
  const text = message.errorMessage ?? '';

  if (isContextOverflow(message)) return 'context_overflow';

  if (isRetryableAssistantError(message)) {
    if (/\b429\b|rate.?limit|too many requests/i.test(text)) return 'rate_limited';

    return /\b529\b|overloaded/i.test(text) ? 'overloaded' : 'internal';
  }

  if (/billing|credit balance|quota|usage.?limit/i.test(text)) return 'billing';

  if (REFUSED.test(text)) return 'refused';

  return /\b40[13]\b|authentication|permission.?(?:error|denied)|unauthorized|api.?key/i.test(text)
    ? 'auth'
    : 'unknown';
}

const noUsage = (): SessionUsage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/**
 * A model's answer as Pi may keep it: a provider's own error text never reaches Pi's stored errors, and a fixed message
 * that Pi classifies the same takes its place.
 */
function sanitizedStream(
  model: Model<Api>,
  open: () => Promise<AssistantMessageEventStream>,
  traced: ((event: AssistantMessageEvent) => void) | undefined,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();

  const push = (event: AssistantMessageEvent) => {
    traced?.(event);
    output.push(event);
  };

  const message = (aborted: boolean, errorMessage: string, usage = noUsage()): AssistantMessage => ({
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage,
    timestamp: Date.now(),
    usage,
  });

  const failed = (aborted: boolean, raw: string, usage?: SessionUsage) =>
    aborted
      ? message(true, 'Model request cancelled', usage)
      : message(false, failureMessage(classifyProviderError(message(false, raw))), usage);

  void (async () => {
    try {
      for await (const event of await open()) {
        if (event.type === 'error') {
          push({
            type: 'error',
            reason: event.reason,
            error: failed(event.reason === 'aborted', event.error.errorMessage ?? '', event.error.usage),
          });

          return;
        }

        push(event);

        if (event.type === 'done') return;
      }

      push({ type: 'error', reason: 'error', error: failed(false, 'Provider stream ended without a result') });
    } catch (error) {
      push({ type: 'error', reason: 'error', error: failed(false, String(error)) });
    }
  })();

  return output;
}

// Kept free in every request for its text, tool definitions and JSON: far more than a full context of text takes.
const TEXT_BYTES = 4 * 1024 * 1024;

// For a model whose catalog entry names no request limit; the smallest any of the providers has.
const REQUEST_BYTES = 20 * 1024 * 1024;

/** What Pi's options tell of a request: only a title has no Pi session, and only a summary is never cached. */
function purposeOf(options: StreamOptions | undefined) {
  if (options?.sessionId === undefined) return 'title';

  return options.cacheRetention === 'none' ? 'compaction' : 'answer';
}

/** A provider as a session uses it: each request carries the bytes of its images, and no error of its own gets out. */
export function sessionProvider<TApi extends Api>(
  provider: Provider<TApi>,
  imageOf: (attachmentId: string) => Promise<ModelImage>,
  trace?: SessionTrace,
): Provider<TApi> {
  const filled = async (model: Model<TApi>, context: TranscriptContext): Promise<TranscriptContext> => {
    const room = (model.inputLimits?.maxRequestBytes ?? REQUEST_BYTES) - TEXT_BYTES;

    return { ...context, messages: await withImages(context.messages, imageOf, room) };
  };

  const traced = (model: Model<TApi>, { messages }: TranscriptContext, options: StreamOptions | undefined) =>
    trace?.modelRequest(model, messages, purposeOf(options));

  return {
    ...provider,
    stream: (model, context, options) =>
      sanitizedStream(
        model,
        async () => provider.stream(model, await filled(model, context), options),
        traced(model, context, options),
      ),
    streamSimple: (model, context, options) =>
      sanitizedStream(
        model,
        async () => provider.streamSimple(model, await filled(model, context), options),
        traced(model, context, options),
      ),
  };
}

export type ModelKeys = Pick<Credentials, 'modelKey'>;

export function sessionModels(
  keys: ModelKeys,
  imageOf: (attachmentId: string) => Promise<ModelImage>,
  trace?: SessionTrace,
) {
  const models = createModels({
    credentials: keyStore(keys),
    // Never fall back to the server's own environment or files for a key.
    authContext: { env: async () => undefined, fileExists: async () => false },
  });

  for (const provider of Object.values(PROVIDERS)) models.setProvider(sessionProvider<Api>(provider, imageOf, trace));

  return models;
}

/** Points a conversation at a model and effort, which Pi reads before every model request. */
export const configureModel = (
  conversation: Pick<Conversation, 'configure'>,
  { provider, id, effort }: SessionCreation['model'],
) => conversation.configure({ model: { provider, modelId: id }, thinkingLevel: effort }, BG);

/** The effort a conversation runs at. Every conversation gets one when it is made, so any other level is corruption. */
export const effortOf = (thinkingLevel: string): ThinkingEffort => ThinkingEffort.parse(thinkingLevel);

/**
 * Points the active conversation at another model or effort. Pi reads both before every model request, so a run in
 * progress continues with them; a fork and a rewind's new conversation copy them. A left-out effort keeps the current
 * one, or the nearest the model takes.
 */
export async function changeModel({ store, harness }: ToolHost, choice: ModelChoice): Promise<void> {
  const conversation = await harness.requireConversation(store.requireSession().runtime.conversationId);
  const effort = choice.effort ?? nearestEffort(choice, effortOf((await conversation.agent(BG)).thinkingLevel));
  await configureModel(conversation, { ...choice, effort });
}

/** The provider of the conversation's model, or why it can't run: Pi no longer has the model, or there is no key. */
export async function readyProvider(
  models: ReturnType<typeof sessionModels>,
  conversation: Conversation,
): Promise<Result<ModelProvider>> {
  const { model } = await conversation.agent(BG);

  if (!model || !models.getModel(model.provider, model.modelId)) return failure('unknown_model');
  const provider = ModelProvider.parse(model.provider);

  if (!(await models.checkAuth(provider))) return failure('model_unavailable', { provider: PROVIDERS[provider].name });

  return success(provider);
}

/** The account's model keys, read for each request, so a key changed in Settings counts from the next one. */
function keyStore(keys: ModelKeys): CredentialStore {
  const readOnly = async () => {
    throw new Error('Model keys are changed through the API only');
  };

  return {
    async read(providerId) {
      const provider = ModelProvider.safeParse(providerId);
      const key = provider.success ? keys.modelKey(provider.data) : undefined;

      return key ? { type: 'api_key', key } : undefined;
    },
    async list() {
      return ModelProvider.options
        .filter((provider) => keys.modelKey(provider) !== undefined)
        .map((providerId) => ({ providerId, type: 'api_key' }));
    },
    modify: readOnly,
    delete: readOnly,
  };
}

/**
 * The session's spend: Pi's ledger summed over every conversation, model and tool. Pi keeps one small ledger per
 * conversation, so this reads one record per conversation, not the transcript.
 */
export async function sessionUsage(harness: LocalPiHarness): Promise<SessionUsage> {
  const ledger = await (await harness.pi()).usage(BG);
  const total = noUsage();

  for (const usage of [...Object.values(ledger.models), ...Object.values(ledger.tools)]) {
    for (const count of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const)
      total[count] += usage[count];

    for (const part of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const)
      total.cost[part] += usage.cost[part];
  }

  return total;
}

import { type ModelChoice, ModelProvider, type RunFailureCode } from '@cloud-swe/protocol';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  CredentialStore,
  Model,
  StreamOptions,
  TranscriptContext,
  Usage,
} from '@earendil-works/pi-ai';
import { createModels, type Provider } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';

import type { Credentials } from '../account/credentials.ts';
import { nearestEffort, PROVIDERS } from '../account/models.ts';
import { SUMMARY_TOKENS } from '../harness/compactor.ts';
import { failureMessage } from '../harness/failures.ts';
import { noUsage, type RunModel } from '../harness/store.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { ModelImage } from '../images/attachments.ts';
import { withImages } from '../images/image-refs.ts';
import { failure, logCallFailed, type Result, success } from '../lib/errors.ts';
import type { SessionTrace } from '../telemetry.ts';

// How each provider says it declined a request, as pi-ai words it: Anthropic, then Google, then OpenAI.
const REFUSED =
  /usage policy|refused to complete|stopped with: (?:sensitive|safety|prohibited_content|blocklist|spii|recitation)|prompt (?:was )?blocked|content_filter|content.?policy/i;

/** Only pi-ai's verdicts decide retry and overflow; the patterns just name the category for the client. */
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

/**
 * A model's answer as the transcript may keep it: a provider's own error text never gets that far, and a fixed message
 * that pi-ai classifies the same takes its place.
 */
function sanitizedStream(
  model: Model<Api>,
  open: () => Promise<AssistantMessageEventStream>,
  traced: ((event: AssistantMessageEvent) => void) | undefined,
  chat: string | undefined,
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

  const failed = (aborted: boolean, raw: string, usage?: Usage) => {
    if (aborted) return message(true, 'Model request cancelled', usage);
    const reason = classifyProviderError(message(false, raw));
    // An SDK's error begins with the status, if there was one.
    const status = /^\D{0,20}\b([45]\d\d)\b/.exec(raw)?.[1];
    logCallFailed(model.provider, { chat, model: model.id, reason, status: status ? Number(status) : undefined });

    return message(false, failureMessage(reason), usage);
  };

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

/**
 * What the options tell of a request: a title and a script's have no session, a summary and a script's no cache, unless it
 * has the limit of one asked over the chat, and only keeping the cache warm wants a single token.
 */
function purposeOf({ sessionId, cacheRetention, maxTokens }: StreamOptions = {}) {
  if (sessionId === undefined) return cacheRetention === 'none' ? 'script' : 'title';
  if (maxTokens === 1) return 'warming';

  return cacheRetention === 'none' || maxTokens === SUMMARY_TOKENS ? 'compaction' : 'answer';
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
        options?.sessionId,
      ),
    streamSimple: (model, context, options) =>
      sanitizedStream(
        model,
        async () => provider.streamSimple(model, await filled(model, context), options),
        traced(model, context, options),
        options?.sessionId,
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

/**
 * Points the active conversation at another model or effort. The next model request reads both, so a run in progress goes
 * on with them. A left-out effort keeps the current one, or the nearest the model takes.
 */
export function changeModel({ store, transcript }: Pick<ToolHost, 'store' | 'transcript'>, choice: ModelChoice) {
  const { conversationId } = store.requireSession();
  const { model } = transcript.requireConversation(conversationId);
  transcript.setModel(conversationId, { ...choice, effort: choice.effort ?? nearestEffort(choice, model.effort) });
}

/** The provider of a conversation's model, or why it can't run: the model is no longer offered, or there is no key. */
export async function readyProvider(
  models: ReturnType<typeof sessionModels>,
  { provider, id }: RunModel,
): Promise<Result<ModelProvider>> {
  if (!models.getModel(provider, id)) return failure('unknown_model');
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

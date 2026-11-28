/**
 * Path: server/src/sessions/models.ts
 * Used by: server/src/sessions/{projection,thread}.ts.
 * Purpose: Pi model setup: read-only credentials, the usable context cap, and a provider wrapper that replaces provider errors with fixed safe messages Pi classifies the same way.
 */

import type { RunFailureCode, SessionUsage } from '@cloud-swe/protocol';
import type { StoredSession, StoredThread } from '@cloud-swe/protocol/storage';
import { BACKGROUND_CONTEXT as BG } from '@earendil-works/chord/context';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  CredentialStore,
  Model,
  StreamOptions,
} from '@earendil-works/pi-ai';
import { createModels, type Provider } from '@earendil-works/pi-ai/models';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { type Conversation, UsageDoc, type UsageState } from '@earendil-works/pi-durable';
import type { PiHarness } from 'agents/harness/pi';

import { AnthropicPayload, linkImages } from './attachments.ts';
import { failureMessage } from './failures.ts';
import { requireConversation } from './pi.ts';

/** Only Pi's verdicts decide retry and overflow; the patterns just name the category for the client. */
export function classifyProviderError(message: AssistantMessage): RunFailureCode {
  const text = message.errorMessage ?? '';

  if (isContextOverflow(message)) return 'context_overflow';

  if (isRetryableAssistantError(message)) {
    if (/\b429\b|rate.?limit|too many requests/i.test(text)) return 'rate_limited';

    return /\b529\b|overloaded/i.test(text) ? 'overloaded' : 'internal';
  }

  if (/billing|credit balance|quota|usage.?limit/i.test(text)) return 'billing';

  if (/usage policy|refused to complete|stopped with: sensitive/i.test(text)) return 'refused';

  return /\b40[13]\b|authentication|permission_error|unauthorized|api.?key/i.test(text) ? 'auth' : 'unknown';
}

/** Provider diagnostics must never reach Pi's persisted errors/checkpoints verbatim; a fixed message classifies the same. */
export function sanitizedProvider<TApi extends Api>(provider: Provider<TApi>): Provider<TApi> {
  return {
    ...provider,
    stream: (model, context, options) => sanitizedStream(model, () => provider.stream(model, context, options)),
    streamSimple: (model, context, options) =>
      sanitizedStream(model, () => provider.streamSimple(model, context, options)),
  };
}

function sanitizedStream(model: Model<Api>, open: () => AssistantMessageEventStream): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();

  const message = (aborted: boolean, errorMessage: string): AssistantMessage => ({
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage,
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  const failure = (aborted: boolean, raw: string) =>
    aborted
      ? message(true, 'Model request cancelled')
      : message(false, failureMessage(classifyProviderError(message(false, raw))));

  void (async () => {
    try {
      for await (const event of open()) {
        if (event.type === 'error') {
          output.push({
            type: 'error',
            reason: event.reason,
            error: failure(event.reason === 'aborted', event.error.errorMessage ?? ''),
          });

          return;
        }

        output.push(event);

        if (event.type === 'done') return;
      }

      output.push({ type: 'error', reason: 'error', error: failure(false, 'Provider stream ended without a result') });
    } catch (error) {
      output.push({ type: 'error', reason: 'error', error: failure(false, String(error)) });
    }
  })();

  return output;
}

// Long-context models get noticeably worse past this, so Pi compacts against it instead of the catalog's window.
const USABLE_CONTEXT_TOKENS = 500_000;

function cappedContext<TApi extends Api>(provider: Provider<TApi>): Provider<TApi> {
  return {
    ...provider,
    getModels: () =>
      provider.getModels().map((model) => ({
        ...model,
        contextWindow: Math.min(model.contextWindow, USABLE_CONTEXT_TOKENS),
      })),
  };
}

/** Each model request fetches the session's attachments by URL; see linkImages. */
function linkedImages<TApi extends Api>(
  provider: Provider<TApi>,
  imageUrl: (attachmentId: string) => Promise<string>,
): Provider<TApi> {
  // Runs after the caller's own onPayload, on whatever that returned.
  const linking =
    (own: StreamOptions['onPayload']): NonNullable<StreamOptions['onPayload']> =>
    async (payload, model) => {
      const replaced = await own?.(payload, model);
      const parsed = AnthropicPayload.safeParse(replaced ?? payload);

      return parsed.success ? linkImages(parsed.data, imageUrl) : replaced;
    };

  return {
    ...provider,
    // Object.assign keeps each API's own options type, which a spread would widen.
    stream: (model, context, options) =>
      provider.stream(model, context, Object.assign({}, options, { onPayload: linking(options?.onPayload) })),
    streamSimple: (model, context, options) =>
      provider.streamSimple(model, context, { ...options, onPayload: linking(options?.onPayload) }),
  };
}

export function sessionModels(
  readKey: () => Promise<string | undefined>,
  imageUrl: (attachmentId: string) => Promise<string>,
) {
  const models = createModels({
    credentials: secretCredentials(readKey),
    // Never fall back to sandbox/ambient environment or filesystem authentication.
    authContext: { env: async () => undefined, fileExists: async () => false },
  });

  models.setProvider(cappedContext(sanitizedProvider(linkedImages(anthropicProvider(), imageUrl))));

  return models;
}

/**
 * Whether the conversation's configured model has a catalog entry and credentials. An unreachable credential store
 * reads as no.
 */
export async function modelAvailable(models: ReturnType<typeof sessionModels>, conversation: Conversation) {
  const { model } = await conversation.agent(BG);

  if (!model || models.getModel(model.provider, model.modelId) === undefined) return false;

  return models.checkAuth(model.provider).then(
    (auth) => auth !== undefined,
    () => false,
  );
}

export function secretCredentials(readKey: () => Promise<string | undefined>): CredentialStore {
  return {
    async read(providerId) {
      if (providerId !== 'anthropic') return undefined;
      const key = await readKey();

      return key ? { type: 'api_key', key } : undefined;
    },
    async list() {
      const key = await readKey();

      return key ? [{ providerId: 'anthropic', type: 'api_key' }] : [];
    },
    async modify() {
      throw new Error('Worker credentials are read-only');
    },
    async delete() {
      throw new Error('Worker credentials are read-only');
    },
  };
}

type Ledger = Pick<UsageState, 'models' | 'tools'>;

/**
 * `total` with every bucket of `ledgers` added, or taken away when `sign` is -1. Never below zero, which rounding in a
 * subtraction of costs could otherwise leave.
 */
function addUsage(total: SessionUsage, ledgers: readonly Ledger[], sign: 1 | -1 = 1): SessionUsage {
  const add = (sum: number, part: number) => Math.max(0, sum + sign * part);

  for (const ledger of ledgers) {
    for (const usage of [...Object.values(ledger.models), ...Object.values(ledger.tools)]) {
      total.input = add(total.input, usage.input);
      total.output = add(total.output, usage.output);
      total.cacheRead = add(total.cacheRead, usage.cacheRead);
      total.cacheWrite = add(total.cacheWrite, usage.cacheWrite);
      total.totalTokens = add(total.totalTokens, usage.totalTokens);
      total.cost.input = add(total.cost.input, usage.cost.input);
      total.cost.output = add(total.cost.output, usage.cost.output);
      total.cost.cacheRead = add(total.cost.cacheRead, usage.cost.cacheRead);
      total.cost.cacheWrite = add(total.cost.cacheWrite, usage.cost.cacheWrite);
      total.cost.total = add(total.cost.total, usage.cost.total);
    }
  }

  return total;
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
 * The session's spend: Pi's ledger summed over every conversation, model and tool. Pi keeps one small ledger per
 * conversation, so this reads one record per conversation, not the transcript.
 */
export async function sessionUsage(harness: PiHarness): Promise<SessionUsage> {
  return addUsage(noUsage(), [await (await harness.pi()).usage(BG)]);
}

/**
 * One thread's spend. A subagent has one conversation, whose ledger is read alone. Every other conversation is the
 * primary's, so its spend is the session's less its subagents'.
 */
export async function threadUsage(harness: PiHarness, session: StoredSession, thread: StoredThread) {
  const pi = await harness.pi();

  const ledger = async (conversationId: string): Promise<Ledger> => {
    const conversation = await requireConversation(harness, conversationId);

    return (await pi.snapshot(UsageDoc, conversation.id, BG)) ?? { models: {}, tools: {} };
  };

  if (thread.kind === 'subagent') return addUsage(noUsage(), [await ledger(thread.conversationId)]);
  const subagents = session.threads.filter((other) => other.kind === 'subagent');

  return addUsage(await sessionUsage(harness), await Promise.all(subagents.map((t) => ledger(t.conversationId))), -1);
}

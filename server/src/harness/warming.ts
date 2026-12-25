import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import {
  CACHE_WARMING_MAX_AGE_MS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
} from '@earendil-works/pi-ai';
import { Clock, Effect } from 'effect';

import { settled } from '../lib/concurrency.ts';

// After an error, the cache lasts just long enough for one more try.
const AGAIN_MS = 5000;

/** A request as it was sent, and what it takes to repeat it. */
export type SentRequest = {
  model: Model<Api>;
  context: Context;
  options: SimpleStreamOptions;
  sentAt: number;
  /** When the provider last read its cache for it. */
  usedAt: number;
  /** How long its prompt was, as the provider counted it. */
  promptTokens: number;
};

type Host = {
  /** Sends a request to its end. What it used is counted there. */
  send: (request: SentRequest, options: SimpleStreamOptions) => Promise<AssistantMessage>;
  /** Whether the next request will still begin like this one. */
  isCurrent: () => boolean;
};

/**
 * Keeps the prompt cache of the last request alive while its calls run, by asking for it again before the cache's time is
 * up, with an answer of one token. Writing a long prompt again costs far more. pi-ai knows each model's lifetime and says
 * when it pays; it ends for good once it wouldn't, or once the cache is lost anyway.
 */
export function keepWarm(request: SentRequest, { send, isCurrent }: Host): Effect.Effect<void> {
  const { model, options, sentAt, promptTokens } = request;
  const lifetime = getPromptCacheTtlMs(model, options);
  const delay = lifetime === undefined ? undefined : getCacheWarmingDelayMs(lifetime);

  if (lifetime === undefined || delay === undefined || !isCacheWarmingReplayable(model, options)) return Effect.void;
  if (evaluateCacheWarming(model, promptTokens, 'streaming').action === 'stop') return Effect.void;
  // One that comes later than this may find the cache gone, and would pay to write it.
  const late = delay + (lifetime - delay) / 2;

  return Effect.gen(function* () {
    let hasFailed = false;

    while (request.usedAt + delay <= sentAt + CACHE_WARMING_MAX_AGE_MS) {
      const due = request.usedAt + delay - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Math.max(hasFailed ? AGAIN_MS : 0, due));
      const now = yield* Clock.currentTimeMillis;

      if (now > request.usedAt + late || !isCurrent()) return;
      const answer = yield* settled((signal) => send(request, getCacheWarmingRequestOptions(options, signal)));

      if (answer.stopReason !== 'error') request.usedAt = now;
      else if (hasFailed) return;
      hasFailed = answer.stopReason === 'error';
    }
  });
}

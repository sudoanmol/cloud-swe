import { RunFailureCode } from '@cloud-swe/protocol';

// pi-ai decides retries and overflow compaction by reading this text, so each one must keep its category's classification.
const FAILURE_MESSAGES = {
  rate_limited: 'Model provider rate limit reached',
  overloaded: 'Model provider is overloaded',
  context_overflow: 'Model prompt is too long',
  auth: 'Model provider rejected the credentials',
  billing:
    'The account or plan that pays for this model has reached its limit. Wait until it resets or add credit, or choose another model.',
  refused:
    'The model provider declined this request under its usage policy. If later messages are declined too, start a new session.',
  unfinished: 'The model stopped before it was done: its answers were empty or cut off',
  internal: 'Model provider internal error',
  unknown: 'Model request failed',
} as const satisfies Record<RunFailureCode, string>;

export function failureMessage(code: RunFailureCode): string {
  return FAILURE_MESSAGES[code];
}

// A run in progress can move to a model of a provider without a key, or whose sign-in ended. pi-ai then makes no request, and says this.
const NO_KEY = 'Provider is not configured';

const NO_KEY_FAILURE = {
  code: 'auth',
  message:
    'Nothing pays for this model: its provider has no key or sign-in. Add it in Settings, or choose another model.',
} as const;

/** Reads a saved safe message back. Anything else, such as an orphaned compaction's reason, stays unknown and unshown. */
export function failureFromDetail(detail: string | undefined) {
  if (detail?.startsWith(NO_KEY)) return NO_KEY_FAILURE;
  const code = RunFailureCode.options.find((candidate) => detail?.includes(FAILURE_MESSAGES[candidate])) ?? 'unknown';

  return { code, message: FAILURE_MESSAGES[code] };
}

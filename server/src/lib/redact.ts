const REDACTED = '[redacted]';

// Shorter values are words such as `true` or a port, and taking those out would garble everything.
const SHORTEST_KNOWN = 8;

// Keys that are recognised by how they look, whoever's they are.
const FORMATS = [
  // Anthropic, OpenAI and Langfuse.
  /\b(?:sk|pk)-[A-Za-z0-9_-]{16,}/g,
  // Google: an API key, then an OAuth token.
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bya29\.[A-Za-z0-9._-]{20,}/g,
  // GitHub.
  /\bgh[a-z]_[A-Za-z0-9_.-]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // AWS.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // Stripe, Clerk and others: `sk_live_…`.
  /\b[a-z]{2,5}_(?:live|test)_[A-Za-z0-9]{16,}/g,
  // Hugging Face, npm and Slack.
  /\b(?:hf|npm)_[A-Za-z0-9]{20,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  // E2B and Firecrawl.
  /\b(?:e2b|fc)[-_][a-f0-9]{24,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
];

// A value after a word that announces a secret: `password=…`, `"apiKey": "…"`, `SECRET_KEY_BASE=…`, also with quotes
// escaped inside JSON. A reference such as `$TOKEN` is no value.
const LABELLED =
  /((?:password|passwd|passphrase|(?:secret|token|(?:api|access|private|encryption|signing)[-_]?key|credentials?)(?:[-_](?:key|base|value|hash|salt))*)[\\"']*\s*[=:]\s*[\\"']*)(?![$[<{(])[^\s"'\\,;&)}\]]{6,}/gi;

// The password in an address: `postgres://user:password@host`.
const IN_URL = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/?#@"']{0,200}:)(?![$[<{(])[^\s/@"'<>]{3,200}(?=@)/gi;

const AUTHORIZATION = /\b((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{12,}/gi;

/** Every way a known value may be written: as it is, inside JSON, and inside a URL. */
const spellings = (value: string) =>
  new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value.toWellFormed())]);

/** `text` with `[redacted]` in place of the `known` values, however they are written. */
export function redactKnown(text: string, known: Iterable<string>): string {
  // Longest first, so a value that starts with another leaves no tail behind.
  const values = [...known]
    .map((value) => value.trim())
    .filter((value) => value.length >= SHORTEST_KNOWN)
    .flatMap((value) => [...spellings(value)])
    .sort((one, other) => other.length - one.length);

  let clean = text;
  for (const value of values) clean = clean.replaceAll(value, REDACTED);

  return clean;
}

/**
 * `text` with `[redacted]` in place of whatever looks like a secret: the `known` values, keys of well-known formats, and
 * the value after a word such as `password=`. It would rather take out too much than too little.
 */
export function redactSecrets(text: string, known: Iterable<string> = []): string {
  let clean = redactKnown(text, known);
  for (const format of FORMATS) clean = clean.replace(format, REDACTED);

  return [IN_URL, AUTHORIZATION, LABELLED].reduce((left, pattern) => left.replace(pattern, `$1${REDACTED}`), clean);
}

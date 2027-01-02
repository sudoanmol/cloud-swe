import { ENVIRONMENT_LIMITS, SecretHosts } from '@cloud-swe/protocol/environments';
import { z } from 'zod';

// An RFC 7230 token.
export const HeaderName = z
  .string()
  .regex(new RegExp(`^[!#$%&'*+.^_\`|~0-9A-Za-z-]{1,${ENVIRONMENT_LIMITS.headerNameLength}}$`));

/**
 * A header an agent may have a key put in: one made for keys, by its name. Others are refused because many servers send
 * them back (`Origin`, `X-Request-Id`, `Idempotency-Key`) or store them with an upload (`x-amz-meta-key`), which would
 * show the key to the agent. One for a proxy is not for the server that the user allowed.
 */
export const KeyHeaderName = HeaderName.refine(
  (name) =>
    /auth|key|token|secret|password|credential/i.test(name) &&
    !/^proxy-|idempotency|websocket|-(meta|info)-/i.test(name),
  'Use a header made for keys, such as Authorization or X-Api-Key',
);

/**
 * What the header says around the key: `{key}` stands for the key, `{base64}` for its Base64, as HTTP Basic wants of
 * `user:password`. The platform writes the whole header, so it must know this. Absent means `defaultFormat`.
 */
export const HeaderFormat = z
  .string()
  .max(64)
  .regex(/^[\x20-\x7e]*$/)
  .refine(
    (format) => format.split(/\{key\}|\{base64\}/).length === 2,
    'Use {key} or {base64} once, as in Bearer {key}',
  );

/**
 * A format an agent may ask for. A server reads `Authorization` as a scheme, a space and the key, and some name a scheme
 * they don't know in their error. So nothing may follow a key that is in the first word: it would be read as the scheme.
 */
export const KeyFormat = HeaderFormat.refine(
  (format) => !/^ *[^ ]*\{(key|base64)\}.* /.test(format),
  'Put the scheme before the key, as in Bearer {key}',
);

/** How most APIs take a key: as a bearer token in `Authorization`, and bare in a header of their own. */
export const defaultFormat = (header: string) => (header.toLowerCase() === 'authorization' ? 'Bearer {key}' : '{key}');

type HeaderParts = { value: string; header: string; format?: string | undefined };

/** The header's whole value, with the key in it. */
export function headerValue({ value, header, format = defaultFormat(header) }: HeaderParts): string {
  // Functions, so a `$&` in a key is not a pattern.
  return format
    .replace('{key}', () => value)
    .replace('{base64}', () => btoa(String.fromCharCode(...new TextEncoder().encode(value))));
}

const HEADER_VALUE = new RegExp(`^[\\x20-\\x7e]{1,${ENVIRONMENT_LIMITS.networkSecretLength}}$`);

/** Whether the key fits its header, which is plain text and which the format's own text counts towards. */
export const fitsHeader = (secret: HeaderParts): boolean => HEADER_VALUE.test(headerValue(secret));

/** Where an agent wants a secret sent. An absent header or format keeps what the secret has, or its default. */
export const NetworkAccess = z.strictObject({
  hosts: SecretHosts,
  header: KeyHeaderName.optional(),
  format: KeyFormat.optional(),
});

export type NetworkAccess = z.infer<typeof NetworkAccess>;

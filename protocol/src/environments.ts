/**
 * Path: protocol/src/environments.ts
 * Used by: the @cloud-swe/protocol/environments package export, protocol/src/{index,storage}.ts.
 * Purpose: Environments: named account-level sets of normal secrets (variables) and write-only network secrets, their names, values, stored shapes and client views.
 */

import { z } from 'zod';

import { SessionId, Timestamp } from './primitives.ts';

export const ENVIRONMENT_LIMITS = {
  environments: 20,
  variables: 50,
  networkSecrets: 20,
  // Across all of an environment's network secrets: a sandbox can have headers for 10 hosts, and GitHub takes two.
  hosts: 8,
  // The longest host a sandbox's provider takes a header for.
  hostLength: 128,
  secretNameLength: 128,
  // Agent mutation receipts kept per environment, newest first.
  receipts: 200,
  variableBytes: 4096,
  // Also the longest header value a sandbox's provider takes, which the key's format counts towards.
  networkSecretLength: 2048,
} as const;

export const EnvironmentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
  .brand<'EnvironmentName'>();

export type EnvironmentName = z.infer<typeof EnvironmentName>;

const RESERVED_NAMES = new Set([
  // Set in every sandbox (server/scripts/e2b-template/sandbox-ca.sh), so a secret can't shadow them.
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_FILE',
  'HTTPLIB2_CA_CERTS',
  'DENO_CERT',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
]);

export const SecretName = z
  .string()
  .regex(new RegExp(`^[A-Za-z_][A-Za-z0-9_]{0,${ENVIRONMENT_LIMITS.secretNameLength - 1}}$`))
  .refine((name) => !name.startsWith('CLOUD_SWE_') && !RESERVED_NAMES.has(name), 'That name is reserved');

/**
 * Domains, with every host under them, a network secret may never be sent to. GitHub's carry the GitHub App's token.
 * E2B's API returns a sandbox's headers, keys included, to whoever holds the key of the account it runs in, and a
 * sandbox's own port URLs would hand a key back to the agent.
 */
const EXCLUDED_DOMAINS = ['github.com', 'githubusercontent.com', 'e2b.app', 'e2b.dev'];

/** Package registries: they would get the key with every install. */
const EXCLUDED_HOSTS = new Set([
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'index.crates.io',
  'proxy.golang.org',
  'jsr.io',
  'npm.jsr.io',
]);

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A lowercase DNS name with at least one dot: no IP literal, port, wildcard or localhost. */
export const Hostname = z
  .string()
  .min(1)
  .max(ENVIRONMENT_LIMITS.hostLength)
  .refine((host) => {
    const labels = host.split('.');

    if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;

    // A numeric final label is an IPv4 literal; no top-level domain is numeric.
    return !/^[0-9]+$/.test(labels.at(-1) ?? '') && labels.at(-1) !== 'localhost';
  }, 'Use a lowercase host name such as api.example.com')
  .refine(
    (host) => !EXCLUDED_HOSTS.has(host) && !EXCLUDED_DOMAINS.some((domain) => `.${host}`.endsWith(`.${domain}`)),
    "Network secrets can't be sent to that host",
  );

const HEADER_NAME_LENGTH = 64;

// An RFC 7230 token.
export const HeaderName = z.string().regex(new RegExp(`^[!#$%&'*+.^_\`|~0-9A-Za-z-]{1,${HEADER_NAME_LENGTH}}$`));

/**
 * A header an agent may have a key put in: one made for keys, by its name. Others are refused because many servers send
 * them back (`Origin`, `X-Request-Id`, `Idempotency-Key`) or store them with an upload (`x-amz-meta-key`), which would
 * show the key to the agent.
 */
export const KeyHeaderName = HeaderName.refine(
  (name) =>
    /auth|key|token|secret|password|credential/i.test(name) && !/idempotency|websocket|-(meta|info)-/i.test(name),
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
  .refine((format) => format.split(/\{key\}|\{base64\}/).length === 2, 'Use {key} or {base64} once, as in Bearer {key}')
  // The provider fills in `${e2b.…}` itself, from the account's stored secrets, and refuses every header over a broken one.
  .refine((format) => !format.includes('$'), 'A format has no $');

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

export const VariableValue = z
  .string()
  .refine((value) => new TextEncoder().encode(value).length <= ENVIRONMENT_LIMITS.variableBytes, 'Value is too long')
  .refine((value) => !value.includes('\0'), 'Value must not contain NUL');

export const NetworkSecretValue = z
  .string()
  .min(1)
  .max(ENVIRONMENT_LIMITS.networkSecretLength)
  .refine((value) => !/[\r\n\0]/.test(value), 'Value must not contain line breaks or NUL');

// None until an agent has asked for its hosts and the user has allowed them.
const AllowedHosts = z
  .array(Hostname)
  .max(ENVIRONMENT_LIMITS.hosts)
  .refine((hosts) => new Set(hosts).size === hosts.length, 'Hosts must be unique');

export const SecretHosts = AllowedHosts.min(1);

// What the sandbox holds instead of a network secret's value; SDKs accept it as a key.
const Placeholder = z
  .string()
  .regex(new RegExp(`^cloudswe_ph_[A-Za-z0-9_]{1,${ENVIRONMENT_LIMITS.secretNameLength}}_[0-9a-f]{32}$`));

const UpdatedBy = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('client') }),
  z.strictObject({ kind: z.literal('session'), sessionId: SessionId }),
]);

export type UpdatedBy = z.infer<typeof UpdatedBy>;

// Server-only stored shapes, kept in the Credentials DO.
const StoredVariable = z.strictObject({ value: VariableValue, updatedAt: Timestamp, updatedBy: UpdatedBy });

const StoredNetworkSecret = z.strictObject({
  value: NetworkSecretValue,
  placeholder: Placeholder,
  hosts: AllowedHosts,
  header: HeaderName,
  format: HeaderFormat.optional(),
  updatedAt: Timestamp,
});

export const StoredEnvironment = z.strictObject({
  name: EnvironmentName,
  variables: z.record(SecretName, StoredVariable),
  networkSecrets: z.record(SecretName, StoredNetworkSecret),
  // An agent mutation by tool call ID, written with the change, so a replayed call never overwrites a newer edit.
  receipts: z.record(z.string().min(1).max(256), z.strictObject({ name: SecretName, at: Timestamp })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type StoredEnvironment = z.infer<typeof StoredEnvironment>;

// The client view. Network secrets are write-only: neither their value nor their placeholder is ever returned.
export const EnvironmentView = z.strictObject({
  name: EnvironmentName,
  variables: z.record(SecretName, StoredVariable),
  networkSecrets: z.record(
    SecretName,
    z.strictObject({ hosts: AllowedHosts, header: z.string(), format: z.string(), updatedAt: Timestamp }),
  ),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type EnvironmentView = z.infer<typeof EnvironmentView>;

export const ListEnvironmentsResponse = z.strictObject({
  environments: z.array(EnvironmentView).max(ENVIRONMENT_LIMITS.environments),
});

export const EnvironmentParams = z.strictObject({ name: EnvironmentName });

export const SecretParams = EnvironmentParams.extend({ key: SecretName });

export const PutEnvironmentRequest = z.strictObject({});

export const SetVariableRequest = z.strictObject({ value: VariableValue });

const HEADER_VALUE = new RegExp(`^[\\x20-\\x7e]{1,${ENVIRONMENT_LIMITS.networkSecretLength}}$`);

/**
 * Whether the key fits its header, which is plain text and which the format's own text counts towards. The provider would
 * fill in a `${e2b.…}` itself.
 */
export function fitsHeader(secret: HeaderParts): boolean {
  const header = headerValue(secret);

  return HEADER_VALUE.test(header) && !header.includes('${e2b.');
}

/** A key added or replaced in Settings. The agent works out where it goes, and a replaced one keeps going there. */
export const SetNetworkSecretRequest = z.strictObject({ value: NetworkSecretValue });

/** Where an agent wants a secret sent. An absent header or format keeps what the secret has, or its default. */
export const NetworkAccess = z.strictObject({
  hosts: SecretHosts,
  header: KeyHeaderName.optional(),
  format: HeaderFormat.optional(),
});

export type NetworkAccess = z.infer<typeof NetworkAccess>;

export const SECRET_REQUEST_LIMITS = { reason: 1000 } as const;

/**
 * The agent's request to send a network secret to `hosts`. Only metadata: a key goes straight from the answer to the
 * environment. With `saved` the environment already holds the key, so the user only allows the hosts.
 */
export const SecretRequest = z.strictObject({
  id: z.uuid(),
  environment: EnvironmentName,
  name: SecretName,
  hosts: SecretHosts,
  header: z.string().min(1).max(HEADER_NAME_LENGTH),
  format: z.string(),
  saved: z.literal(true).optional(),
  reason: z.string().min(1).max(SECRET_REQUEST_LIMITS.reason),
  state: z.enum(['pending', 'provided', 'declined']),
  createdAt: Timestamp,
  decidedAt: Timestamp.optional(),
});

export type SecretRequest = z.infer<typeof SecretRequest>;

export const SecretRequestParams = z.strictObject({ sessionId: SessionId, requestId: z.uuid() });

// The client shows the hosts plainly; the user enters the key, allows a saved one, or declines.
export const AnswerSecretRequest = z.union([
  z.strictObject({ value: NetworkSecretValue }),
  z.strictObject({ allow: z.literal(true) }),
  z.strictObject({ decline: z.literal(true) }),
]);

export type AnswerSecretRequest = z.infer<typeof AnswerSecretRequest>;

/** How a decided request reads to the model. Names and hosts only. */
export function secretRequestMessage({
  name,
  state,
  hosts,
  saved,
}: Pick<SecretRequest, 'name' | 'state' | 'hosts' | 'saved'>): string {
  const to = hosts.join(', ');

  if (state === 'declined') {
    return `The user declined to ${saved ? `allow the network secret ${name} for ${to}` : `provide the network secret ${name}`}. Don't ask for it again unless they bring it up.`;
  }

  return saved
    ? `The user allowed the network secret ${name} for ${to}. Commands you start from now on can use it there; use it exactly like the real key.`
    : `The user stored the network secret ${name} for ${to}. Commands you start from now on have ${name} set to a placeholder; use it exactly like the real key.`;
}

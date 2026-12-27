import { z } from 'zod';

import { SessionId, Timestamp } from './primitives.ts';

export const ENVIRONMENT_LIMITS = {
  environments: 20,
  variables: 50,
  networkSecrets: 20,
  // Across all of an environment's network secrets: a sandbox can have headers for 10 hosts, and GitHub takes three.
  hosts: 7,
  // The longest host a sandbox's provider takes a header for.
  hostLength: 128,
  secretNameLength: 128,
  headerNameLength: 64,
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
 * sandbox's own port URLs would hand a key back to the agent. Boat's API and its sandboxes' URLs are under one domain.
 */
const EXCLUDED_DOMAINS = ['github.com', 'githubusercontent.com', 'e2b.app', 'e2b.dev', 'boat.dev'];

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
export const AllowedHosts = z
  .array(Hostname)
  .max(ENVIRONMENT_LIMITS.hosts)
  .refine((hosts) => new Set(hosts).size === hosts.length, 'Hosts must be unique');

export const SecretHosts = AllowedHosts.min(1);

const UpdatedBy = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('client') }),
  z.strictObject({ kind: z.literal('session'), sessionId: SessionId }),
]);

export type UpdatedBy = z.infer<typeof UpdatedBy>;

const Variable = z.strictObject({ value: VariableValue, updatedAt: Timestamp, updatedBy: UpdatedBy });

// The client view. Network secrets are write-only: neither their value nor their placeholder is ever returned.
export const EnvironmentView = z.strictObject({
  name: EnvironmentName,
  variables: z.record(SecretName, Variable),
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

/** A key added or replaced in Settings. The agent works out where it goes, and a replaced one keeps going there. */
export const SetNetworkSecretRequest = z.strictObject({ value: NetworkSecretValue });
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
  header: z.string().min(1).max(ENVIRONMENT_LIMITS.headerNameLength),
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

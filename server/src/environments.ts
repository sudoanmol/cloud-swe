/**
 * Path: server/src/environments.ts
 * Used by: server/src/{credentials,index}.ts.
 * Purpose: Account environments over Credentials DO storage (variables, write-only network secrets, agent receipts) and the /v1/environments routes. No response carries a network value or placeholder.
 */

import type { ApiErrorCode } from '@cloud-swe/protocol';
import {
  defaultFormat,
  ENVIRONMENT_LIMITS,
  EnvironmentParams,
  EnvironmentView,
  fitsHeader,
  headerValue,
  ListEnvironmentsResponse,
  type NetworkAccess,
  PutEnvironmentRequest,
  SecretParams,
  SetNetworkSecretRequest,
  SetVariableRequest,
  StoredEnvironment,
  type UpdatedBy,
} from '@cloud-swe/protocol/environments';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';

import { credentialsStub, type Env } from './env.ts';
import { apiError } from './errors.ts';
import { hex } from './ids.ts';
import { type KvLister, type KvReader, type KvWriter, listParsed, readParsed } from './storage.ts';
import type { HostHeaders } from './workspaces/provider.ts';

type EnvironmentResult = EnvironmentView | { error: ApiErrorCode };

/**
 * What a sandbox may hold: variable values and network-secret placeholders, never a network value. `revision` changes
 * whenever `networkHeaders` would.
 */
type SandboxView = { variables: Record<string, string>; placeholders: Record<string, string>; revision: string };

const PREFIX = 'env:';

const read = (storage: KvReader, name: string) => readParsed(storage, PREFIX + name, StoredEnvironment);

function view(stored: StoredEnvironment): EnvironmentView {
  return EnvironmentView.parse({
    name: stored.name,
    variables: stored.variables,
    networkSecrets: Object.fromEntries(
      Object.entries(stored.networkSecrets).map(
        ([name, { hosts, header, format = defaultFormat(header), updatedAt }]) => [
          name,
          { hosts, header, format, updatedAt },
        ],
      ),
    ),
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  });
}

async function write(storage: KvWriter, stored: z.input<typeof StoredEnvironment>): Promise<EnvironmentView> {
  const parsed = StoredEnvironment.parse(stored);
  await storage.put(PREFIX + parsed.name, parsed);

  return view(parsed);
}

export async function listEnvironments(storage: KvLister): Promise<EnvironmentView[]> {
  return (await listParsed(storage, PREFIX, StoredEnvironment)).map(view);
}

export async function hasEnvironment(storage: KvReader, name: string): Promise<boolean> {
  return (await storage.get(PREFIX + name)) !== undefined;
}

export async function putEnvironment(
  storage: KvReader & KvWriter & KvLister,
  name: string,
): Promise<EnvironmentResult> {
  const existing = await read(storage, name);

  if (existing) return view(existing);

  if ((await storage.list({ prefix: PREFIX })).size >= ENVIRONMENT_LIMITS.environments) {
    return { error: 'environment_limit' };
  }

  const now = new Date().toISOString();

  return write(storage, { name, variables: {}, networkSecrets: {}, receipts: {}, createdAt: now, updatedAt: now });
}

export async function deleteEnvironment(
  storage: { delete(key: string): Promise<boolean> },
  name: string,
): Promise<boolean> {
  return storage.delete(PREFIX + name);
}

function withReceipt(stored: StoredEnvironment, receiptId: string | undefined, name: string, at: string) {
  if (!receiptId) return stored.receipts;
  const entries = Object.entries({ ...stored.receipts, [receiptId]: { name, at } });

  return Object.fromEntries(
    entries.toSorted(([, a], [, b]) => b.at.localeCompare(a.at)).slice(0, ENVIRONMENT_LIMITS.receipts),
  );
}

/**
 * Sets a variable, or deletes it when `value` is null. With a receipt ID (the agent's tool call), a replay finds the
 * receipt written with the first change and returns without overwriting a newer edit.
 */
export async function setVariable(
  storage: KvReader & KvWriter,
  environment: string,
  name: string,
  value: string | null,
  by: UpdatedBy,
  receiptId?: string,
): Promise<EnvironmentResult> {
  const stored = await read(storage, environment);

  if (!stored) return { error: 'environment_not_found' };

  if (receiptId && stored.receipts[receiptId]) return view(stored);

  if (stored.networkSecrets[name]) return { error: 'secret_name_conflict' };
  const variables = { ...stored.variables };
  const now = new Date().toISOString();

  if (value === null) delete variables[name];
  else {
    if (!variables[name] && Object.keys(variables).length >= ENVIRONMENT_LIMITS.variables) {
      return { error: 'environment_limit' };
    }

    variables[name] = { value, updatedAt: now, updatedBy: by };
  }

  return write(storage, {
    ...stored,
    variables,
    receipts: withReceipt(stored, receiptId, name, now),
    updatedAt: now,
  });
}

/** What changes about a secret. Absent parts stay as they are, and hosts are only added. */
export type NetworkSecretChange = Partial<NetworkAccess> & { value?: string };

type NetworkSecret = StoredEnvironment['networkSecrets'][string];

/** `existing` after a change. `value` is absent while nobody has entered the key. */
function merged(existing: NetworkSecret | undefined, { value, hosts = [], header, format }: NetworkSecretChange) {
  const sameHeader = header === undefined || header.toLowerCase() === existing?.header.toLowerCase();

  return {
    value: value ?? existing?.value,
    hosts: [...new Set([...(existing?.hosts ?? []), ...hosts])],
    header: sameHeader ? (existing?.header ?? 'Authorization') : header,
    // A format belongs to the header it was given for.
    format: format ?? (sameHeader ? existing?.format : undefined),
  };
}

/** The secret `name` after `change`, or why it can't be stored. */
function changedSecret({ variables, networkSecrets }: StoredEnvironment, name: string, change: NetworkSecretChange) {
  const existing = networkSecrets[name];
  const others = Object.entries(networkSecrets).flatMap(([other, secret]) => (other === name ? [] : [secret]));
  const next = merged(existing, change);
  const refuse = (error: ApiErrorCode) => ({ error });

  if (variables[name]) return refuse('secret_name_conflict');

  if (!existing && others.length >= ENVIRONMENT_LIMITS.networkSecrets) return refuse('environment_limit');

  // A host's header holds one key.
  const taken = others.some(
    (other) =>
      other.header.toLowerCase() === next.header.toLowerCase() && other.hosts.some((host) => next.hosts.includes(host)),
  );

  if (taken) return refuse('network_header_conflict');

  // A sandbox can have headers for a limited number of hosts.
  if (new Set([...next.hosts, ...others.flatMap((other) => other.hosts)]).size > ENVIRONMENT_LIMITS.hosts)
    return refuse('network_host_limit');

  if (next.value !== undefined && !fitsHeader({ ...next, value: next.value })) return refuse('network_secret_unfit');

  return next;
}

/** Adds or changes a secret. The placeholder stays on a change, so a running process keeps a working key. */
export async function setNetworkSecret(
  storage: KvReader & KvWriter,
  environment: string,
  name: string,
  change: NetworkSecretChange,
): Promise<EnvironmentResult> {
  const stored = await read(storage, environment);

  if (!stored) return { error: 'environment_not_found' };
  const next = changedSecret(stored, name, change);

  if ('error' in next) return next;
  const { value } = next;

  if (value === undefined) return { error: 'network_secret_missing' };
  const updatedAt = new Date().toISOString();

  const placeholder =
    stored.networkSecrets[name]?.placeholder ??
    `cloudswe_ph_${name}_${hex(crypto.getRandomValues(new Uint8Array(16)))}`;

  return write(storage, {
    ...stored,
    networkSecrets: { ...stored.networkSecrets, [name]: { ...next, value, placeholder, updatedAt } },
    updatedAt,
  });
}

type AccessAnswer =
  | { error: ApiErrorCode }
  // The user has allowed every host already, so nothing waits for them. `changed` says whether the header did.
  | { ask: false; changed: boolean }
  // The user has to allow `hosts`, every one the answer lets the key go to, and to enter the key unless it is `saved`.
  | { ask: true; saved: boolean; hosts: string[]; header: string; format: string };

/**
 * An agent asks for a secret to be sent somewhere. Another header for hosts the user has allowed applies at once; a new
 * host, a missing key or a `newKey` needs the user. What can't be stored is refused here, before the user is asked.
 */
export async function requestNetworkAccess(
  storage: KvReader & KvWriter,
  environment: string,
  name: string,
  access: NetworkAccess,
  newKey: boolean,
): Promise<AccessAnswer> {
  const stored = await read(storage, environment);

  if (!stored) return { error: 'environment_not_found' };
  const next = changedSecret(stored, name, access);

  if ('error' in next) return next;
  const { header, format = defaultFormat(header) } = next;
  const existing = newKey ? undefined : stored.networkSecrets[name];

  // A new key also goes to the hosts the name already has.
  if (!existing) return { ask: true, saved: false, hosts: next.hosts, header, format };
  const hosts = access.hosts.filter((host) => !existing.hosts.includes(host));

  if (hosts.length > 0) return { ask: true, saved: true, hosts, header, format };
  const changed = header !== existing.header || format !== (existing.format ?? defaultFormat(existing.header));

  // What it would refuse was refused above.
  if (changed) await setNetworkSecret(storage, environment, name, access);

  return { ask: false, changed };
}

export async function deleteNetworkSecret(
  storage: KvReader & KvWriter,
  environment: string,
  name: string,
): Promise<EnvironmentResult> {
  const stored = await read(storage, environment);

  if (!stored) return { error: 'environment_not_found' };
  const networkSecrets = { ...stored.networkSecrets };
  delete networkSecrets[name];

  return write(storage, { ...stored, networkSecrets, updatedAt: new Date().toISOString() });
}

/** A deleted or missing environment reads as empty. */
export async function sandboxView(storage: KvReader, environment: string): Promise<SandboxView> {
  const stored = await read(storage, environment);
  const secrets = Object.entries(stored?.networkSecrets ?? {});

  return {
    variables: Object.fromEntries(Object.entries(stored?.variables ?? {}).map(([name, { value }]) => [name, value])),
    placeholders: Object.fromEntries(secrets.map(([name, { placeholder }]) => [name, placeholder])),
    revision: JSON.stringify(secrets.map(([name, { updatedAt }]) => [name, updatedAt])),
  };
}

/** Every network secret as the header it goes in, by host. */
export async function networkHeaders(storage: KvReader, environment: string): Promise<HostHeaders> {
  const stored = await read(storage, environment);
  const headers: HostHeaders = {};

  for (const secret of Object.values(stored?.networkSecrets ?? {}))
    for (const host of secret.hosts) headers[host] = { ...headers[host], [secret.header]: headerValue(secret) };

  return headers;
}

/** For the agent's prompt: names, and where each network secret goes. No value and no placeholder. */
export async function promptView(storage: KvReader, environment: string) {
  const stored = await read(storage, environment);

  return {
    variables: Object.keys(stored?.variables ?? {}),
    networkSecrets: Object.entries(stored?.networkSecrets ?? {}).map(
      ([name, { hosts, header, format = defaultFormat(header) }]) => ({ name, hosts, header: `${header}: ${format}` }),
    ),
  };
}

const respond = (c: Context, result: EnvironmentResult) =>
  'error' in result ? apiError(result.error) : c.json(result);

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S> | undefined> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));

  return parsed.success ? parsed.data : undefined;
}

export function environmentRoutes(app: Hono<{ Bindings: Env }>) {
  app.use('/v1/environments/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/v1/environments', async (c) =>
    c.json(ListEnvironmentsResponse.parse({ environments: await credentialsStub(c.env).listEnvironments() })),
  );

  app.on(['PUT', 'DELETE'], '/v1/environments/:name', async (c) => {
    const params = EnvironmentParams.safeParse(c.req.param());

    if (!params.success) return apiError('invalid_request');
    const store = credentialsStub(c.env);

    if (c.req.method === 'DELETE') {
      return (await store.deleteEnvironment(params.data.name))
        ? new Response(null, { status: 204 })
        : apiError('environment_not_found');
    }

    if (!(await body(c, PutEnvironmentRequest))) return apiError('invalid_request');

    return respond(c, await store.putEnvironment(params.data.name));
  });

  app.on(['PUT', 'DELETE'], '/v1/environments/:name/variables/:key', async (c) => {
    const params = SecretParams.safeParse(c.req.param());

    if (!params.success) return apiError('invalid_request');
    const { name, key } = params.data;
    let value: string | null = null;

    if (c.req.method === 'PUT') {
      const request = await body(c, SetVariableRequest);

      if (!request) return apiError('invalid_request');
      value = request.value;
    }

    return respond(c, await credentialsStub(c.env).setVariable(name, key, value, { kind: 'client' }));
  });

  app.on(['PUT', 'DELETE'], '/v1/environments/:name/network-secrets/:key', async (c) => {
    const params = SecretParams.safeParse(c.req.param());

    if (!params.success) return apiError('invalid_request');
    const { name, key } = params.data;
    const store = credentialsStub(c.env);

    if (c.req.method === 'DELETE') return respond(c, await store.deleteNetworkSecret(name, key));
    const secret = await body(c, SetNetworkSecretRequest);

    return secret ? respond(c, await store.setNetworkSecret(name, key, secret)) : apiError('invalid_request');
  });
}

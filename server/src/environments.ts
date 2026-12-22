/**
 * Path: server/src/environments.ts
 * Used by: server/src/app.ts, server/src/prompts/index.ts, server/src/sandbox/sync.ts, server/src/sessions/create.ts, server/src/tools/{environment,secret-requests}.ts.
 * Purpose: Account environments (variables, write-only network secrets, agent receipts), each one sealed record, and the /v1/environments routes. No response carries a network value or placeholder.
 */

import type { ApiErrorCode } from '@cloud-swe/protocol';
import {
  defaultFormat,
  ENVIRONMENT_LIMITS,
  EnvironmentParams,
  EnvironmentView,
  headerValue,
  ListEnvironmentsResponse,
  PutEnvironmentRequest,
  SecretParams,
  SetNetworkSecretRequest,
  SetVariableRequest,
  StoredEnvironment,
  type UpdatedBy,
} from '@cloud-swe/protocol/environments';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';

import { decode, encode, type StateDb } from './db/state.ts';
import { apiError } from './errors.ts';
import { hex } from './ids.ts';
import type { Services } from './services.ts';
import type { HostHeaders } from './workspaces/provider.ts';

type EnvironmentResult = EnvironmentView | { error: ApiErrorCode };

/**
 * What a sandbox may hold: variable values and network-secret placeholders, never a network value. `revision` changes
 * whenever `networkHeaders` would.
 */
type SandboxView = { variables: Record<string, string>; placeholders: Record<string, string>; revision: string };

type Row = { name: string; sealed: Uint8Array };

// The name a record is sealed under, so one environment's record can't stand in for another's.
const sealName = (name: string) => `environment:${name}`;

const unseal = (db: StateDb, { name, sealed }: Row) => decode(StoredEnvironment, db.vault.open(sealName(name), sealed));

function read(db: StateDb, name: string): StoredEnvironment | undefined {
  const row = db.sql.query<Row, [string]>('SELECT name, sealed FROM environments WHERE name = ?').get(name);

  return row ? unseal(db, row) : undefined;
}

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

function write(db: StateDb, stored: z.input<typeof StoredEnvironment>): EnvironmentView {
  const record = encode(StoredEnvironment, stored);
  db.sql
    .query('INSERT OR REPLACE INTO environments (name, sealed) VALUES (?, ?)')
    .run(stored.name, db.vault.seal(sealName(stored.name), record));

  return view(decode(StoredEnvironment, record));
}

const listEnvironments = (db: StateDb): EnvironmentView[] =>
  db.sql
    .query<Row, []>('SELECT name, sealed FROM environments ORDER BY name')
    .all()
    .map((row) => view(unseal(db, row)));

export const hasEnvironment = (db: StateDb, name: string): boolean =>
  db.sql.query('SELECT 1 FROM environments WHERE name = ?').get(name) !== null;

export function putEnvironment(db: StateDb, name: string): EnvironmentResult {
  const existing = read(db, name);

  if (existing) return view(existing);

  if (listEnvironments(db).length >= ENVIRONMENT_LIMITS.environments) return { error: 'environment_limit' };

  const now = new Date().toISOString();

  return write(db, { name, variables: {}, networkSecrets: {}, receipts: {}, createdAt: now, updatedAt: now });
}

export const deleteEnvironment = (db: StateDb, name: string): boolean =>
  db.sql.query('DELETE FROM environments WHERE name = ?').run(name).changes > 0;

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
export function setVariable(
  db: StateDb,
  environment: string,
  name: string,
  value: string | null,
  by: UpdatedBy,
  receiptId?: string,
): EnvironmentResult {
  const stored = read(db, environment);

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

  return write(db, {
    ...stored,
    variables,
    receipts: withReceipt(stored, receiptId, name, now),
    updatedAt: now,
  });
}

/**
 * Mints the placeholder on first set and keeps it on update, so running processes keep a working key. A host's header
 * holds one key, and a sandbox can have headers for a limited number of hosts, so both are refused here, where the
 * person saving the key can choose which one to give up.
 */
export function setNetworkSecret(
  db: StateDb,
  environment: string,
  name: string,
  { value, hosts, header, format }: z.output<typeof SetNetworkSecretRequest>,
): EnvironmentResult {
  const stored = read(db, environment);

  if (!stored) return { error: 'environment_not_found' };

  if (stored.variables[name]) return { error: 'secret_name_conflict' };
  const existing = stored.networkSecrets[name];

  if (!existing && Object.keys(stored.networkSecrets).length >= ENVIRONMENT_LIMITS.networkSecrets) {
    return { error: 'environment_limit' };
  }

  const others = Object.entries(stored.networkSecrets).flatMap(([other, secret]) => (other === name ? [] : [secret]));

  const taken = others.some(
    (other) => other.header.toLowerCase() === header.toLowerCase() && other.hosts.some((host) => hosts.includes(host)),
  );

  if (taken) return { error: 'network_header_conflict' };

  if (new Set([...hosts, ...others.flatMap((other) => other.hosts)]).size > ENVIRONMENT_LIMITS.hosts)
    return { error: 'network_host_limit' };

  const now = new Date().toISOString();
  const placeholder = existing?.placeholder ?? `cloudswe_ph_${name}_${hex(crypto.getRandomValues(new Uint8Array(16)))}`;

  return write(db, {
    ...stored,
    networkSecrets: { ...stored.networkSecrets, [name]: { value, placeholder, hosts, header, format, updatedAt: now } },
    updatedAt: now,
  });
}

export function deleteNetworkSecret(db: StateDb, environment: string, name: string): EnvironmentResult {
  const stored = read(db, environment);

  if (!stored) return { error: 'environment_not_found' };
  const networkSecrets = { ...stored.networkSecrets };
  delete networkSecrets[name];

  return write(db, { ...stored, networkSecrets, updatedAt: new Date().toISOString() });
}

/** A deleted or missing environment reads as empty. */
export function sandboxView(db: StateDb, environment: string): SandboxView {
  const stored = read(db, environment);
  const secrets = Object.entries(stored?.networkSecrets ?? {});

  return {
    variables: Object.fromEntries(Object.entries(stored?.variables ?? {}).map(([name, { value }]) => [name, value])),
    placeholders: Object.fromEntries(secrets.map(([name, { placeholder }]) => [name, placeholder])),
    revision: JSON.stringify(secrets.map(([name, { updatedAt }]) => [name, updatedAt])),
  };
}

/** Every network secret as the header it goes in, by host. */
export function networkHeaders(db: StateDb, environment: string): HostHeaders {
  const stored = read(db, environment);
  const headers: HostHeaders = {};

  for (const secret of Object.values(stored?.networkSecrets ?? {}))
    for (const host of secret.hosts) headers[host] = { ...headers[host], [secret.header]: headerValue(secret) };

  return headers;
}

/** Names only, for the agent's prompt. */
export function promptView(db: StateDb, environment: string) {
  const stored = read(db, environment);

  return {
    variables: Object.keys(stored?.variables ?? {}),
    networkSecrets: Object.entries(stored?.networkSecrets ?? {}).map(([name, { hosts }]) => ({ name, hosts })),
  };
}

const respond = (c: Context, result: EnvironmentResult) =>
  'error' in result ? apiError(result.error) : c.json(result);

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S> | undefined> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));

  return parsed.success ? parsed.data : undefined;
}

export function environmentRoutes(app: Hono, { db }: Services) {
  app.use('/v1/environments/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/v1/environments', (c) => c.json(ListEnvironmentsResponse.parse({ environments: listEnvironments(db) })));

  app.on(['PUT', 'DELETE'], '/v1/environments/:name', async (c) => {
    const params = EnvironmentParams.safeParse(c.req.param());

    if (!params.success) return apiError('invalid_request');

    if (c.req.method === 'DELETE') {
      return deleteEnvironment(db, params.data.name)
        ? new Response(null, { status: 204 })
        : apiError('environment_not_found');
    }

    if (!(await body(c, PutEnvironmentRequest))) return apiError('invalid_request');

    return respond(c, putEnvironment(db, params.data.name));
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

    return respond(c, setVariable(db, name, key, value, { kind: 'client' }));
  });

  app.on(['PUT', 'DELETE'], '/v1/environments/:name/network-secrets/:key', async (c) => {
    const params = SecretParams.safeParse(c.req.param());

    if (!params.success) return apiError('invalid_request');
    const { name, key } = params.data;

    if (c.req.method === 'DELETE') return respond(c, deleteNetworkSecret(db, name, key));
    const parsed = SetNetworkSecretRequest.safeParse(await c.req.json().catch(() => null));

    if (!parsed.success) {
      return apiError(
        parsed.error.issues.some((issue) => issue.path[0] === 'hosts') ? 'invalid_host' : 'invalid_request',
      );
    }

    return respond(c, setNetworkSecret(db, name, key, parsed.data));
  });
}

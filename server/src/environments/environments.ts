import { randomBytes } from 'node:crypto';

import { Timestamp } from '@cloud-swe/protocol';
import {
  ENVIRONMENT_LIMITS,
  EnvironmentParams,
  EnvironmentView,
  ListEnvironmentsResponse,
  PutEnvironmentRequest,
  SecretParams,
  SetNetworkSecretRequest,
  SetVariableRequest,
  type UpdatedBy,
  AllowedHosts,
  EnvironmentName,
  NetworkSecretValue,
  SecretName,
} from '@cloud-swe/protocol/environments';
import type { Hono } from 'hono';
import { z } from 'zod';

import { decode, encode, type StateDb } from '../db/state.ts';
import { failure, parse, parseBody, respond, type Result, success } from '../lib/errors.ts';
import type { HostHeaders } from '../sandboxes/provider.ts';
import type { Services } from '../services.ts';
import { defaultFormat, fitsHeader, HeaderFormat, HeaderName, headerValue, type NetworkAccess } from './key-header.ts';

// What the sandbox holds instead of a network secret's value; SDKs accept it as a key.
const Placeholder = z
  .string()
  .regex(new RegExp(`^cloudswe_ph_[A-Za-z0-9_]{1,${ENVIRONMENT_LIMITS.secretNameLength}}_[0-9a-f]{32}$`));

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
  variables: EnvironmentView.shape.variables,
  networkSecrets: z.record(SecretName, StoredNetworkSecret),
  // An agent mutation by tool call ID, written with the change, so a replayed call never overwrites a newer edit.
  receipts: z.record(z.string().min(1).max(256), z.strictObject({ name: SecretName, at: Timestamp })),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type StoredEnvironment = z.infer<typeof StoredEnvironment>;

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

  db.environmentChanged();

  return view(decode(StoredEnvironment, record));
}

const listEnvironments = (db: StateDb): EnvironmentView[] =>
  db.sql
    .query<Row, []>('SELECT name, sealed FROM environments ORDER BY name')
    .all()
    .map((row) => view(unseal(db, row)));

export const hasEnvironment = (db: StateDb, name: string): boolean =>
  db.sql.query('SELECT 1 FROM environments WHERE name = ?').get(name) !== null;

export function putEnvironment(db: StateDb, name: string): Result<EnvironmentView> {
  const existing = read(db, name);

  if (existing) return success(view(existing));

  if (listEnvironments(db).length >= ENVIRONMENT_LIMITS.environments) return failure('environment_limit');

  const now = new Date().toISOString();

  return success(write(db, { name, variables: {}, networkSecrets: {}, receipts: {}, createdAt: now, updatedAt: now }));
}

export function deleteEnvironment(db: StateDb, name: string): Result<null> {
  if (db.sql.query('DELETE FROM environments WHERE name = ?').run(name).changes === 0)
    return failure('environment_not_found');

  db.environmentChanged();

  return success(null);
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
export function setVariable(
  db: StateDb,
  environment: string,
  name: string,
  value: string | null,
  by: UpdatedBy,
  receiptId?: string,
): Result<EnvironmentView> {
  const stored = read(db, environment);

  if (!stored) return failure('environment_not_found');
  if (receiptId && stored.receipts[receiptId]) return success(view(stored));
  if (stored.networkSecrets[name]) return failure('secret_name_conflict');
  const variables = { ...stored.variables };
  const now = new Date().toISOString();

  if (value === null) delete variables[name];
  else {
    if (!variables[name] && Object.keys(variables).length >= ENVIRONMENT_LIMITS.variables)
      return failure('environment_limit');

    variables[name] = { value, updatedAt: now, updatedBy: by };
  }

  const receipts = withReceipt(stored, receiptId, name, now);

  return success(write(db, { ...stored, variables, receipts, updatedAt: now }));
}

/** What changes about a secret. Absent parts stay as they are, and hosts are only added. */
type NetworkSecretChange = Partial<NetworkAccess> & { value?: string };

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

  if (variables[name]) return failure('secret_name_conflict');

  if (!existing && others.length >= ENVIRONMENT_LIMITS.networkSecrets) return failure('environment_limit');

  // A host's header holds one key.
  const taken = others.some(
    (other) =>
      other.header.toLowerCase() === next.header.toLowerCase() && other.hosts.some((host) => next.hosts.includes(host)),
  );

  if (taken) return failure('network_header_conflict');

  // A sandbox can have headers for a limited number of hosts.
  if (new Set([...next.hosts, ...others.flatMap((other) => other.hosts)]).size > ENVIRONMENT_LIMITS.hosts)
    return failure('network_host_limit');

  if (next.value !== undefined && !fitsHeader({ ...next, value: next.value })) return failure('network_secret_unfit');

  return success(next);
}

/** Adds or changes a secret. The placeholder stays on a change, so a running process keeps a working key. */
export function setNetworkSecret(
  db: StateDb,
  environment: string,
  name: string,
  change: NetworkSecretChange,
): Result<EnvironmentView> {
  const stored = read(db, environment);

  if (!stored) return failure('environment_not_found');
  const next = changedSecret(stored, name, change);

  if (!next.ok) return next;
  const { value } = next.value;

  if (value === undefined) return failure('network_secret_missing');
  const updatedAt = new Date().toISOString();

  const placeholder =
    stored.networkSecrets[name]?.placeholder ?? `cloudswe_ph_${name}_${randomBytes(16).toString('hex')}`;

  const secret = { ...next.value, value, placeholder, updatedAt };

  return success(write(db, { ...stored, networkSecrets: { ...stored.networkSecrets, [name]: secret }, updatedAt }));
}

type AccessAnswer =
  // The user has allowed every host already, so nothing waits for them. `changed` says whether the header did.
  | { ask: false; changed: boolean }
  // The user has to allow `hosts`, every one the answer lets the key go to, and to enter the key unless it is `saved`.
  | { ask: true; saved: boolean; hosts: string[]; header: string; format: string };

/**
 * An agent asks for a secret to be sent somewhere. Another header for hosts the user has allowed applies at once; a new
 * host, a missing key or a `newKey` needs the user. What can't be stored is refused here, before the user is asked.
 */
export function requestNetworkAccess(
  db: StateDb,
  environment: string,
  name: string,
  access: NetworkAccess,
  newKey: boolean,
): Result<AccessAnswer> {
  const stored = read(db, environment);

  if (!stored) return failure('environment_not_found');
  const next = changedSecret(stored, name, access);

  if (!next.ok) return next;
  const { header, format = defaultFormat(header) } = next.value;
  const existing = newKey ? undefined : stored.networkSecrets[name];

  // A new key also goes to the hosts the name already has.
  if (!existing) return success({ ask: true, saved: false, hosts: next.value.hosts, header, format });
  const hosts = access.hosts.filter((host) => !existing.hosts.includes(host));

  if (hosts.length > 0) return success({ ask: true, saved: true, hosts, header, format });
  const changed = header !== existing.header || format !== (existing.format ?? defaultFormat(existing.header));

  // What it would refuse was refused above.
  if (changed) setNetworkSecret(db, environment, name, access);

  return success({ ask: false, changed });
}

export function deleteNetworkSecret(db: StateDb, environment: string, name: string): Result<EnvironmentView> {
  const stored = read(db, environment);

  if (!stored) return failure('environment_not_found');
  const networkSecrets = { ...stored.networkSecrets };
  delete networkSecrets[name];

  return success(write(db, { ...stored, networkSecrets, updatedAt: new Date().toISOString() }));
}

/**
 * What a sandbox may hold: variable values and network-secret placeholders, never a network value. `revision` changes
 * whenever `networkHeaders` would. A deleted or missing environment reads as empty.
 */
export function sandboxView(db: StateDb, environment: string) {
  const stored = read(db, environment);
  const secrets = Object.entries(stored?.networkSecrets ?? {});

  return {
    variables: Object.fromEntries(Object.entries(stored?.variables ?? {}).map(([name, { value }]) => [name, value])),
    placeholders: Object.fromEntries(secrets.map(([name, { placeholder }]) => [name, placeholder])),
    revision: JSON.stringify(secrets.map(([name, { updatedAt }]) => [name, updatedAt])),
  };
}

/** Every value of the environment, network secrets included, for taking them out of text (lib/redact.ts). */
export function secretValues(db: StateDb, environment: string): string[] {
  const stored = read(db, environment);

  return [...Object.values(stored?.variables ?? {}), ...Object.values(stored?.networkSecrets ?? {})].map(
    ({ value }) => value,
  );
}

/** Every network secret as the header it goes in, by host. */
export function networkHeaders(db: StateDb, environment: string): HostHeaders {
  const stored = read(db, environment);
  const headers: HostHeaders = {};

  for (const secret of Object.values(stored?.networkSecrets ?? {}))
    for (const host of secret.hosts) headers[host] = { ...headers[host], [secret.header]: headerValue(secret) };

  return headers;
}

/** For the agent's prompt: names, and where each network secret goes. No value and no placeholder. */
export function promptView(db: StateDb, environment: string) {
  const stored = read(db, environment);

  return {
    variables: Object.keys(stored?.variables ?? {}),
    networkSecrets: Object.entries(stored?.networkSecrets ?? {}).map(
      ([name, { hosts, header, format = defaultFormat(header) }]) => ({ name, hosts, header: `${header}: ${format}` }),
    ),
  };
}

export function environmentRoutes(app: Hono, { db }: Services) {
  app.use('/v1/environments/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/v1/environments', (c) => c.json(ListEnvironmentsResponse.parse({ environments: listEnvironments(db) })));

  app.put('/v1/environments/:name', async (c) => {
    const { name } = parse(EnvironmentParams, c.req.param());
    await parseBody(c, PutEnvironmentRequest);

    return respond(putEnvironment(db, name));
  });

  app.delete('/v1/environments/:name', (c) =>
    respond(deleteEnvironment(db, parse(EnvironmentParams, c.req.param()).name), 204),
  );

  const variable = '/v1/environments/:name/variables/:key';

  app.put(variable, async (c) => {
    const { name, key } = parse(SecretParams, c.req.param());
    const { value } = await parseBody(c, SetVariableRequest);

    return respond(setVariable(db, name, key, value, { kind: 'client' }));
  });

  app.delete(variable, (c) => {
    const { name, key } = parse(SecretParams, c.req.param());

    return respond(setVariable(db, name, key, null, { kind: 'client' }));
  });

  const networkSecret = '/v1/environments/:name/network-secrets/:key';

  app.put(networkSecret, async (c) => {
    const { name, key } = parse(SecretParams, c.req.param());

    return respond(setNetworkSecret(db, name, key, await parseBody(c, SetNetworkSecretRequest)));
  });

  app.delete(networkSecret, (c) => {
    const { name, key } = parse(SecretParams, c.req.param());

    return respond(deleteNetworkSecret(db, name, key));
  });
}

import type { ENVIRONMENT_LIMITS, EnvironmentView, RESERVED_NAMES } from '@cloud-swe/protocol/environments';

import type { Pair } from './env-file.ts';

type Limits = typeof ENVIRONMENT_LIMITS;

const MOST = { normal: 50, network: 20 } satisfies { normal: Limits['variables']; network: Limits['networkSecrets'] };
const VARIABLE_BYTES: Limits['variableBytes'] = 4096;
const NETWORK_LENGTH: Limits['networkSecretLength'] = 2048;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Set in every sandbox. The server refuses them too, and so do names of our own. */
const RESERVED: Record<(typeof RESERVED_NAMES)[number], true> = {
  NODE_EXTRA_CA_CERTS: true,
  REQUESTS_CA_BUNDLE: true,
  SSL_CERT_FILE: true,
  HTTPLIB2_CA_CERTS: true,
  DENO_CERT: true,
  GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: true,
  PATH: true,
  HOME: true,
  USER: true,
  SHELL: true,
  PWD: true,
};

/** `normal`: the agent can read it. `network`: a proxy outside the sandbox puts it into requests, and the agent never sees it. */
export type Kind = 'normal' | 'network';

export type Row = {
  id: string;
  key: string;
  value: string;
  kind: Kind;
  /** As the server has it. It never gives back the value of a network secret. */
  saved?: { key: string; kind: Kind; value?: string };
  error?: string;
};

export const emptyRow = (): Row => ({ id: crypto.randomUUID(), key: '', value: '', kind: 'normal' });

/** A network secret that is saved. Its value can be replaced, but it can't become anything else: nobody can read it. */
export const isSealed = ({ saved }: Row) => saved?.kind === 'network';
const isBlank = (row: Row) => row.key.trim() === '' && row.value === '' && !row.saved;

export function rowsOf(environment: EnvironmentView | undefined): Row[] {
  if (!environment) return [emptyRow()];

  const rows: Row[] = [
    ...Object.entries(environment.variables).map(([key, { value }]) => ({
      id: key,
      key,
      value,
      kind: 'normal' as const,
      saved: { key, kind: 'normal' as const, value },
    })),
    ...Object.keys(environment.networkSecrets).map((key) => ({
      id: key,
      key,
      value: '',
      kind: 'network' as const,
      saved: { key, kind: 'network' as const },
    })),
  ];

  return rows.length > 0 ? rows : [emptyRow()];
}

/** Puts pasted pairs into the form: into the row of the same name, or else into new rows from where the paste was. */
export function withPairs(rows: readonly Row[], pairs: readonly Pair[], at: string): Row[] {
  const values = new Map(pairs.map(({ key, value }) => [key, value]));

  const filled = rows.map((row) => {
    const value = values.get(row.key);
    if (value === undefined) return row;
    values.delete(row.key);

    return { ...row, value, error: undefined };
  });

  const index = filled.findIndex(({ id }) => id === at);
  const target = filled[index];
  const place = target && !isBlank({ ...target, value: '' }) ? index + 1 : Math.max(index, 0);
  const fresh = [...values].map(([key, value]) => ({ ...emptyRow(), key, value }));

  return [...filled.slice(0, place), ...fresh, ...filled.slice(place)].filter((row) => !isBlank(row));
}

export function nameProblem(name: string, taken: readonly string[]) {
  if (name === '') return 'Give it a name.';
  if (!NAME.test(name)) return 'Use small letters, digits and dashes, 40 at most, and no dash first.';

  return taken.includes(name) ? 'There is already an environment with this name.' : undefined;
}

function problemOf(row: Row, keys: readonly string[]) {
  const { key, value, kind } = row;
  if (key === '') return 'It needs a name.';
  if (!KEY.test(key)) return 'A name has letters, digits and underscores, and no digit first.';
  if (Object.hasOwn(RESERVED, key) || key.startsWith('CLOUD_SWE_')) return 'Every sandbox sets this one itself.';
  if (keys.filter((other) => other === key).length > 1) return 'This name is here twice.';
  if (kind === 'normal')
    return new TextEncoder().encode(value).length > VARIABLE_BYTES ? 'A value has 4 kB at most.' : undefined;
  if (value === '') return isSealed(row) ? undefined : 'It needs a value.';
  if (/[\r\n]/.test(value)) return 'A network secret is one line, as it goes into a request’s header.';

  return value.length > NETWORK_LENGTH ? 'A network secret has 2,048 characters at most.' : undefined;
}

/** The rows that are filled in, each with what is wrong with it, and what is wrong with them together. */
export function checked(rows: readonly Row[]) {
  const used = rows.filter((row) => !isBlank(row)).map((row) => ({ ...row, key: row.key.trim() }));
  const keys = used.map(({ key }) => key);
  const result = used.map((row) => ({ ...row, error: problemOf(row, keys) }));
  const over = (['normal', 'network'] as const).find(
    (kind) => used.filter((row) => row.kind === kind).length > MOST[kind],
  );

  return {
    rows: result,
    isFine: !over && result.every(({ error }) => error === undefined),
    problem: over && `An environment has ${MOST[over]} ${over} secrets at most.`,
  };
}

export type Change = { method: 'PUT' | 'DELETE'; kind: Kind; key: string; value?: string; row?: string };

/** What the server has to be told, in order. What goes comes first: a name can't be of both kinds even for a moment. */
export function changesOf(before: readonly Row[], rows: readonly Row[]): Change[] {
  const kept = new Set(rows.map(({ key, kind }) => `${kind} ${key}`));
  const saved = before.flatMap((row) => (row.saved ? [row.saved] : []));

  return [
    ...saved
      .filter(({ key, kind }) => !kept.has(`${kind} ${key}`))
      .map(({ key, kind }): Change => ({ method: 'DELETE', kind, key })),
    ...rows
      .filter((row) => {
        const old = saved.find(({ key, kind }) => key === row.key && kind === row.kind);
        if (row.kind === 'network') return row.value !== '';

        return !old || old.value !== row.value;
      })
      .map(({ id, key, kind, value }): Change => ({ method: 'PUT', kind, key, value, row: id })),
  ];
}

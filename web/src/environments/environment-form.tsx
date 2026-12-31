import type { EnvironmentView } from '@cloud-swe/protocol/environments';
import * as stylex from '@stylexjs/stylex';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff, Plus, X } from 'lucide-react';
import { type ClipboardEvent, useId, useState } from 'react';

import { api } from '../data/api.ts';
import { environmentsQuery } from '../data/queries.ts';
import { color, radius, screen } from '../tokens.stylex.ts';
import { Button, IconButton } from '../ui/button.tsx';
import { Dialog } from '../ui/dialog.tsx';
import { field } from '../ui/field.ts';
import { parseEnvFile } from './env-file.ts';
import {
  type Change,
  changesOf,
  checked,
  emptyRow,
  isSealed,
  type Kind,
  nameProblem,
  type Row,
  rowsOf,
  withPairs,
} from './rows.ts';

const styles = stylex.create({
  part: { display: 'flex', flexDirection: 'column', gap: 7, marginBottom: 22 },
  name: { maxWidth: { default: 320, [screen.phone]: 'none' } },
  head: { display: 'flex', alignItems: 'end', gap: 12, marginBottom: 10 },
  words: { flexGrow: 1, minWidth: 0 },
  rows: { display: 'flex', flexDirection: 'column', gap: { default: 8, [screen.phone]: 18 } },
  row: {
    display: 'grid',
    alignItems: 'start',
    gap: 8,
    gridTemplateAreas: {
      default: '"key value kind remove" "error error error error"',
      [screen.phone]: '"key remove" "value value" "kind kind" "error error"',
    },
    gridTemplateColumns: { default: 'minmax(0, 4fr) minmax(0, 5fr) auto auto', [screen.phone]: 'minmax(0, 1fr) auto' },
    rowGap: { default: 0, [screen.phone]: 6 },
  },
  key: { gridArea: 'key' },
  value: {
    display: 'block',
    height: 'auto',
    minHeight: { default: 38, [screen.phone]: 44 },
    maxHeight: 120,
    paddingBlock: { default: 9, [screen.phone]: 11 },
    fieldSizing: 'content',
    gridArea: 'value',
    lineHeight: '18px',
    overflowWrap: 'anywhere',
    resize: 'none',
  },
  hidden: { WebkitTextSecurity: 'disc' },
  remove: { gridArea: 'remove', height: { default: 38, [screen.phone]: 44 } },
  error: { gridArea: 'error', paddingTop: { default: 6, [screen.phone]: 0 } },
  kinds: {
    display: 'flex',
    gap: 2,
    height: { default: 38, [screen.phone]: 44 },
    padding: 3,
    backgroundColor: color.active,
    borderRadius: radius.medium,
    gridArea: 'kind',
  },
  kind: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    flexGrow: 1,
    justifyContent: 'center',
    paddingInline: 10,
    backgroundColor: { default: 'transparent', ':has(:checked)': color.raised },
    borderRadius: 6,
    boxShadow: { default: 'none', ':has(:checked)': `0 1px 2px ${color.shadow}` },
    color: { default: color.inkMuted, ':has(:checked)': color.ink },
    fontSize: 13,
    fontWeight: 500,
    outlineColor: color.sky,
    outlineStyle: { default: 'none', ':has(:focus-visible)': 'solid' },
    outlineWidth: 2,
    userSelect: 'none',
  },
  radio: { position: 'absolute', inset: 0, appearance: 'none', outline: 'none' },
  add: { alignSelf: 'start', marginTop: 10 },
  legend: {
    display: 'grid',
    gap: '4px 12px',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    marginTop: 20,
    paddingTop: 16,
    borderTopColor: color.line,
    borderTopStyle: 'solid',
    borderTopWidth: 1,
  },
  term: { fontSize: 13, fontWeight: 500, lineHeight: '18px' },
  meaning: { margin: 0 },
  delete: { marginRight: 'auto' },
});

const KINDS = { normal: 'Normal', network: 'Network' } satisfies Record<Kind, string>;
const PATHS = { normal: 'variables', network: 'network-secrets' } satisfies Record<Kind, string>;

function KindSwitch({ row, onPick }: { row: Row; onPick: (kind: Kind) => void }) {
  const group = useId();

  return (
    <fieldset
      aria-label={`Kind of ${row.key || 'this secret'}`}
      disabled={isSealed(row)}
      {...stylex.props(styles.kinds)}
    >
      {(['normal', 'network'] as const).map((kind) => (
        <label key={kind} {...stylex.props(styles.kind)}>
          <input
            type="radio"
            name={group}
            checked={row.kind === kind}
            onChange={() => onPick(kind)}
            {...stylex.props(styles.radio)}
          />
          {KINDS[kind]}
        </label>
      ))}
    </fieldset>
  );
}

type RowProps = {
  row: Row;
  isShown: boolean;
  onChange: (change: Partial<Row>) => void;
  onPaste: (event: ClipboardEvent) => void;
  onRemove: () => void;
};

function SecretRow({ row, isShown, onChange, onPaste, onRemove }: RowProps) {
  const errorId = useId();
  const about = row.key || 'this secret';
  const problem = { 'aria-invalid': row.error !== undefined, 'aria-describedby': row.error ? errorId : undefined };

  return (
    <li {...stylex.props(styles.row)}>
      <input
        aria-label="Name"
        placeholder="NAME"
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        value={row.key}
        disabled={isSealed(row)}
        onChange={({ target }) => onChange({ key: target.value })}
        onPaste={onPaste}
        {...problem}
        {...stylex.props(field.box, field.mono, styles.key)}
      />
      <textarea
        aria-label={`Value of ${about}`}
        placeholder={isSealed(row) ? 'Saved. Type to replace it' : 'Value'}
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        rows={1}
        value={row.value}
        onChange={({ target }) => onChange({ value: target.value })}
        onPaste={onPaste}
        {...problem}
        {...stylex.props(field.box, field.mono, styles.value, !isShown && row.value !== '' && styles.hidden)}
      />
      <KindSwitch row={row} onPick={(kind) => onChange({ kind })} />
      <IconButton label={`Remove ${about}`} onClick={onRemove} style={styles.remove}>
        <X size={16} aria-hidden />
      </IconButton>
      {row.error && (
        <p id={errorId} {...stylex.props(field.error, styles.error)}>
          {row.error}
        </p>
      )}
    </li>
  );
}

const pathOf = (name: string, { kind, key }: Pick<Change, 'kind' | 'key'>) =>
  `/environments/${name}/${PATHS[kind]}/${key}`;

/** Makes the changes one by one, and returns the rows as they are then: what failed says why, and can be tried again. */
async function saveRows(name: string, before: readonly Row[], rows: readonly Row[]) {
  const after = new Map(rows.map((row) => [row.id, row]));
  const removed = new Set<Row>();
  let problem: string | undefined;

  for (const { method, kind, key, value, row: id } of changesOf(before, rows)) {
    const row = id === undefined ? undefined : after.get(id);

    try {
      // oxlint-disable-next-line no-await-in-loop -- one name can move from one kind to the other, so their order counts.
      await api(method, pathOf(name, { kind, key }), method === 'PUT' ? { value } : undefined); // react-doctor-disable-line react-doctor/async-await-in-loop -- as above.
      if (row)
        after.set(row.id, { ...row, error: undefined, saved: { key, kind, ...(kind === 'normal' && { value }) } });
      if (row) continue;
      for (const row of before) if (row.saved?.key === key && row.saved.kind === kind) removed.add(row);
      // The row lives on under another name or kind, which isn't saved yet.
      for (const held of after.values())
        if (held.saved?.key === key && held.saved.kind === kind) after.set(held.id, { ...held, saved: undefined });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'It was not saved.';
      if (row) after.set(row.id, { ...row, error: reason });
      else problem = `${key} was not removed. ${reason}`;
    }
  }

  // What the server has now, for the next attempt.
  const held = before.filter((row) => !removed.has(row) && !after.has(row.id));

  return { rows: [...after.values()], before: [...held, ...after.values()], problem };
}

type Props = {
  /** Undefined for a new one. */
  environment: EnvironmentView | undefined;
  taken: readonly string[];
  isOpen: boolean;
  onClose: () => void;
  /** Its name, or null once it is deleted. */
  onSaved: (name: string | null) => void;
};

/** Makes an environment, or changes one: its name and its secrets, typed or pasted as a whole `.env` file. */
export default function EnvironmentForm({ environment, taken, isOpen, onClose, onSaved }: Props) {
  const client = useQueryClient();
  const nameId = useId();
  const [before, setBefore] = useState(() => rowsOf(environment));
  const [rows, setRows] = useState(before);
  const [name, setName] = useState(environment?.name ?? '');
  // Made by an attempt whose secrets weren't all saved.
  const [made, setMade] = useState<string | undefined>(environment?.name);
  const [nameError, setNameError] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [isShown, setShown] = useState(false);
  const [isDeleting, setDeleting] = useState(false);

  const change = (id: string, changed: Partial<Row>) =>
    setRows((held) => held.map((row) => (row.id === id ? { ...row, error: undefined, ...changed } : row)));

  const paste = (event: ClipboardEvent, row: Row, isKey: boolean) => {
    const text = event.clipboardData.getData('text');
    const pairs = parseEnvFile(text);
    // A value may itself look like a pair. Only a name's field, or a row without a name, takes a file.
    if (pairs.length === 0 || (!isKey && row.key !== '')) return;
    event.preventDefault();
    setRows((held) => withPairs(held, pairs, row.id));
  };

  const save = useMutation({
    meta: { isShown: true },
    mutationFn: async (valid: Row[]) => {
      if (!made) await api('PUT', `/environments/${name}`, {});
      setMade(name);

      return saveRows(name, before, valid);
    },
    onSuccess: (result) => {
      setBefore(result.before);
      setRows(result.rows);
      setProblem(result.problem);
      if (result.problem || result.rows.some(({ error }) => error)) return;
      onSaved(name);
      onClose();
    },
    onSettled: () => client.invalidateQueries({ queryKey: environmentsQuery.queryKey }),
  });

  const remove = useMutation({
    meta: { isShown: true },
    mutationFn: () => api('DELETE', `/environments/${name}`),
    onSuccess: async () => {
      onSaved(null);
      onClose();
      await client.invalidateQueries({ queryKey: environmentsQuery.queryKey });
    },
  });

  const submit = () => {
    const result = checked(rows);
    const wrongName = made ? undefined : nameProblem(name, taken);
    setRows(result.rows.length > 0 ? result.rows : [emptyRow()]);
    setNameError(wrongName);
    setProblem(result.problem);
    if (result.isFine && !wrongName) save.mutate(result.rows);
  };

  const isBusy = save.isPending || remove.isPending;
  const failure = problem ?? save.error?.message ?? remove.error?.message;

  return (
    <Dialog
      title={environment ? `Edit ${environment.name}` : 'New environment'}
      size="wide"
      isOpen={isOpen}
      onClose={onClose}
      foot={
        <>
          {environment && (
            <Button
              tone={isDeleting ? 'danger' : 'ghost'}
              disabled={isBusy}
              onClick={() => (isDeleting ? remove.mutate() : setDeleting(true))}
              style={styles.delete}
            >
              {isDeleting ? 'Delete it with its secrets' : 'Delete'}
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="solid" disabled={isBusy} onClick={submit}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      {!environment && (
        <div {...stylex.props(styles.part, styles.name)}>
          <label htmlFor={nameId} {...stylex.props(field.label)}>
            Name
          </label>
          <input
            id={nameId}
            placeholder="payments"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            value={name}
            disabled={made !== undefined}
            aria-invalid={nameError !== undefined}
            onChange={({ target }) => {
              setName(target.value.toLowerCase().replace(/\s/g, '-'));
              setNameError(undefined);
            }}
            {...stylex.props(field.box, field.mono)}
          />
          {nameError && <p {...stylex.props(field.error)}>{nameError}</p>}
        </div>
      )}
      <div {...stylex.props(styles.head)}>
        <div {...stylex.props(styles.words)}>
          <h3 {...stylex.props(field.label)}>Secrets</h3>
          <p {...stylex.props(field.note)}>Paste a whole .env file into a name, and it fills the rows.</p>
        </div>
        <IconButton label={isShown ? 'Hide the values' : 'Show the values'} onClick={() => setShown(!isShown)}>
          {isShown ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
        </IconButton>
      </div>
      <ul {...stylex.props(styles.rows)}>
        {rows.map((row) => (
          <SecretRow
            key={row.id}
            row={row}
            isShown={isShown}
            onChange={(changed) => change(row.id, changed)}
            onPaste={(event) => paste(event, row, event.currentTarget instanceof HTMLInputElement)}
            onRemove={() =>
              setRows((held) => {
                const left = held.filter(({ id }) => id !== row.id);

                return left.length > 0 ? left : [emptyRow()];
              })
            }
          />
        ))}
      </ul>
      <Button tone="ghost" onClick={() => setRows((held) => [...held, emptyRow()])} style={styles.add}>
        <Plus size={15} aria-hidden />
        Add a secret
      </Button>
      {failure && (
        <p role="alert" {...stylex.props(field.error)}>
          {failure}
        </p>
      )}
      <dl {...stylex.props(styles.legend)}>
        <dt {...stylex.props(styles.term)}>Normal</dt>
        <dd {...stylex.props(field.note, styles.meaning)}>An environment variable. The agent can read its value.</dd>
        <dt {...stylex.props(styles.term)}>Network</dt>
        <dd {...stylex.props(field.note, styles.meaning)}>
          For an API key. The agent never sees it: it is added to requests outside the sandbox, and only for hosts that
          you allow when the agent asks.
        </dd>
      </dl>
    </Dialog>
  );
}

// What is recorded about each run, and the table that compares them.

import { readFile } from 'node:fs/promises';

import { type Entry, SessionUsage, ThinkingEffort } from '@cloud-swe/protocol';
import { z } from 'zod';

import type { Chat } from './chat.ts';

export const Result = z.object({
  /** When the command that ran it started: with `repeat`, names one pass over the tasks. */
  pass: z.string(),
  startedAt: z.iso.datetime(),
  task: z.string(),
  repeat: z.int().positive(),
  model: z.string(),
  effort: ThinkingEffort,
  commit: z.string(),
  tag: z.string(),
  variant: z.string(),
  settings: z.array(z.string()),
  /** Null when the tests could not run: the benchmark itself failed, or the provider refused the key. */
  reward: z.number().nullable(),
  /** `completed`, `failed: <code>`, `cancelled`, `timeout`, or `error: <what broke in the benchmark>`. */
  ended: z.string(),
  testsTimedOut: z.boolean(),
  usage: SessionUsage.nullable(),
  turns: z.int(),
  /** Null when the run changed no file in a way we can see. */
  turnsBeforeEdit: z.int().nullable(),
  tools: z.record(z.string(), z.int()),
  failedEdits: z.int(),
  compactions: z.int(),
  /** Reads and commands that are the same as an earlier one, with no edit in between. */
  refetched: z.int(),
  wallMs: z.number(),
  modelMs: z.number(),
  toolMs: z.number(),
  waitingMs: z.number(),
  /** The machine's one-minute load average before and after. */
  load: z.tuple([z.number(), z.number()]),
});

export type Result = z.output<typeof Result>;

const EDITS = ['edit', 'write'];

// A shell command that writes a file: models often do that instead of calling `write`.
const SHELL_EDIT = /\bsed\s+(?:-\w+\s+)*-i|\btee\s|\bcat\s*>|<<\s*\S+\s*>\s*\S|>\s*\S+\s*<</;

type ToolEntry = Extract<Entry, { kind: 'tool' }>;

/** A call and, for a script, the calls it made. */
const callsOf = (entry: ToolEntry) => [
  { name: entry.name, failed: entry.outcome.kind === 'failed', what: JSON.stringify(entry.arguments) },
  ...entry.nestedCalls.map(({ name, status, argumentsPreview }) => ({
    name,
    failed: status === 'failed',
    what: argumentsPreview,
  })),
];

const isEdit = (entry: ToolEntry) =>
  callsOf(entry).some(({ name, failed }) => !failed && EDITS.includes(name)) ||
  (entry.name === 'bash' && SHELL_EDIT.test(JSON.stringify(entry.arguments)));

/** What a chat's transcript says about how the agent worked. A turn is one answer of the model. */
function measure(entries: readonly Entry[]) {
  const tools: Record<string, number> = {};
  const seen = new Set<string>();
  let [turns, failedEdits, compactions, refetched] = [0, 0, 0, 0];
  let turnsBeforeEdit: number | null = null;

  for (const entry of entries) {
    if (entry.kind === 'message' && entry.role === 'assistant') turns++;
    if (entry.kind === 'native' && entry.nativeKind === 'pi.compaction') compactions++;
    if (entry.kind !== 'tool') continue;

    for (const { name, failed, what } of callsOf(entry)) {
      tools[name] = (tools[name] ?? 0) + 1;
      if (failed && EDITS.includes(name)) failedEdits++;
      if (name !== 'read' && name !== 'bash') continue;
      if (seen.has(`${name} ${what}`)) refetched++;
      seen.add(`${name} ${what}`);
    }

    if (!isEdit(entry)) continue;
    // The answer that holds the edit is not before it.
    turnsBeforeEdit ??= turns - 1;
    // Running the tests again, or reading what changed, fetches something new.
    seen.clear();
  }

  return { turns, turnsBeforeEdit, tools, failedEdits, compactions, refetched };
}

/** The part of a result that comes from the chat; all zero when there was none. */
export const chatNumbers = (chat: Chat | undefined) => ({
  usage: chat?.session.usage ?? null,
  ...measure(chat?.entries ?? []),
  wallMs: chat?.wallMs ?? 0,
  modelMs: chat?.clock.model ?? 0,
  toolMs: chat?.clock.tool ?? 0,
  waitingMs: chat?.clock.waiting ?? 0,
});

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => (values.length === 0 ? Number.NaN : sum(values) / values.length);

/** The value `share` of the way through them, nearest rank. */
const quantile = (values: number[], share: number) =>
  values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(share * values.length) - 1)] ?? Number.NaN;

const solved = (result: Result) => (result.reward ?? 0) >= 1;
const costOf = (results: Result[]) => sum(results.map(({ usage }) => usage?.cost.total ?? 0));
const show = (value: number, format: (value: number) => string) => (Number.isFinite(value) ? format(value) : '–');
const dollars = (value: number) => show(value, (one) => `$${one.toFixed(3)}`);
const percent = (value: number) => show(value, (one) => `${(one * 100).toFixed(1)}%`);
const seconds = (value: number) => show(value, (one) => `${Math.round(one / 1000)} s`);
const plain = (value: number) => show(value, (one) => one.toFixed(1));

const between = (values: number[], format: (value: number) => string) =>
  values.length < 2 ? 'one pass' : `${format(Math.min(...values))} to ${format(Math.max(...values))}`;

/** The rows of one column of the table: every number of one tag, variant, setting, model, effort and commit. */
function column(results: Result[]): [string, string][] {
  const scored = results.filter(({ reward }) => reward !== null);
  const wins = scored.filter(solved);
  const usage = results.flatMap((result) => (result.usage ? [result.usage] : []));
  const tokens = (kind: 'input' | 'cacheRead' | 'cacheWrite' | 'output') => sum(usage.map((one) => one[kind]));
  const [input, read, written] = [tokens('input'), tokens('cacheRead'), tokens('cacheWrite')];
  const perRun = (count: number) => show(count / results.length, (one) => Math.round(one).toLocaleString('en-US'));
  const edits = sum(results.map(({ tools }) => sum(EDITS.map((name) => tools[name] ?? 0))));
  const [model, tool] = [sum(results.map(({ modelMs }) => modelMs)), sum(results.map(({ toolMs }) => toolMs))];
  const walls = scored.map(({ wallMs }) => wallMs);
  const passes = [...Map.groupBy(scored, ({ pass, repeat }) => `${pass} ${repeat}`).values()];
  const rate = (some: Result[]) => some.filter(solved).length / some.length;

  return [
    ['Cost per solved task (the score)', dollars(costOf(scored) / wins.length)],
    ['Pass@1', `${percent(rate(scored))} (${wins.length}/${scored.length})`],
    ['Total cost', dollars(costOf(results))],
    [
      'Not scored: the benchmark, its downloads, the key or the provider failed',
      String(results.length - scored.length),
    ],
    ['Ended by the time limit', String(results.filter(({ ended }) => ended === 'timeout').length)],
    ['Tests that ran out of time', String(results.filter(({ testsTimedOut }) => testsTimedOut).length)],
    ['Input read from the cache', percent(read / (input + read + written))],
    ['Tokens per run: new input', perRun(input)],
    ['Tokens per run: cache reads', perRun(read)],
    ['Tokens per run: cache writes', perRun(written)],
    ['Tokens per run: output', perRun(tokens('output'))],
    ['Wall time, median', seconds(quantile(walls, 0.5))],
    ['Wall time, p90', seconds(quantile(walls, 0.9))],
    ['Model time / tool time', `${percent(model / (model + tool))} / ${percent(tool / (model + tool))}`],
    ['Turns per solved task', plain(mean(wins.map(({ turns }) => turns)))],
    ['Turns before the first edit', plain(mean(scored.flatMap(({ turnsBeforeEdit: before }) => before ?? [])))],
    ['Failed edits', `${percent(sum(results.map(({ failedEdits }) => failedEdits)) / edits)} of ${edits}`],
    ['Fetched again, per run', plain(mean(results.map(({ refetched }) => refetched)))],
    ['Compactions, per run', plain(mean(results.map(({ compactions }) => compactions)))],
    ['Spread between passes: Pass@1', between(passes.map(rate), percent)],
    [
      'Spread between passes: score',
      between(
        passes.map((pass) => costOf(pass) / pass.filter(solved).length),
        dollars,
      ),
    ],
    ['Highest load average', plain(Math.max(...results.flatMap(({ load }) => load)))],
  ];
}

const table = (rows: string[][]) => {
  const widths = (rows[0] ?? []).map((_, index) => Math.max(...rows.map((row) => row[index]?.length ?? 0)));

  return rows
    .map((row) =>
      row
        .map((cell, index) => cell.padEnd(widths[index] ?? 0))
        .join('   ')
        .trimEnd(),
    )
    .join('\n');
};

export async function readResults(files: readonly string[]): Promise<Result[]> {
  if (files.length === 0) throw new Error('Name the results.jsonl files to report on');
  const texts = await Promise.all(files.map((file) => readFile(file, 'utf8')));

  return texts.flatMap((text) =>
    text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => Result.parse(JSON.parse(line))),
  );
}

/** Everything as text: one column for each harness and setting, then each task's own numbers. */
export function report(results: readonly Result[]): string {
  const groups = Map.groupBy(results, ({ tag, variant, settings, model, effort, commit }) =>
    [tag, variant, ...settings, `${model} ${effort}`, commit].join(' · '),
  );

  const names = [...groups.keys()];
  const letters = names.map((_, index) => String.fromCharCode(65 + index));
  const columns = [...groups.values()].map(column);
  const labels = columns[0]?.map(([label]) => label) ?? [];
  const scored = [...groups.values()].map((group) => group.filter(({ reward }) => reward !== null));
  const tasks = [...new Set(results.map(({ task }) => task))].toSorted();
  // A run that stopped at its budget lacks the hardest tasks of its last pass.
  const uneven =
    new Set(scored.map((group) => tasks.map((task) => group.filter((one) => one.task === task).length).join())).size >
    1;

  const taskRow = (task: string) => [
    task,
    ...scored.map((group) => {
      const runs = group.filter((result) => result.task === task);

      if (runs.length === 0) return 'not scored';
      const turns = plain(mean(runs.map((run) => run.turns)));

      return `${runs.filter(solved).length}/${runs.length}  ${dollars(costOf(runs) / runs.length)}  ${turns} turns`;
    }),
  ];

  return [
    ...names.map((name, index) => `${letters[index]}: ${name}`),
    ...(uneven
      ? ['', "WARNING: the columns didn't score each task equally often, so their totals can't be compared."]
      : []),
    '',
    table([['', ...letters], ...labels.map((label, row) => [label, ...columns.map((one) => one[row]?.[1] ?? '')])]),
    '',
    table([['Task (solved, mean cost, mean turns)', ...letters], ...tasks.map(taskRow)]),
    '',
    "The costs leave out each chat's title, and what the model was writing when a run was cut off.",
  ].join('\n');
}

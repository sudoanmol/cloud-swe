// What a tool call did, in the few words its row shows, and what several did, in a sentence.

import type { ToolActivity } from '@cloud-swe/protocol';

/** What a call did, for the sentence about several. */
type Deed = 'read' | 'change' | 'run' | 'search' | 'open' | 'clone' | 'delegate' | 'other';

export type StepIcon =
  | 'thought'
  | 'file'
  | 'web'
  | 'git'
  | 'skill'
  | 'plug'
  | 'terminal'
  | 'edit'
  | 'subagent'
  | 'page'
  | 'tool'
  | 'key';

type Words = {
  deed: Deed;
  icon: StepIcon;
  /** What it did, does, and wanted to do. */
  did: string;
  doing: string;
  tried: string;
  detail?: string;
  /** A path, a command or a name from code. */
  isCode?: boolean;
  /** Said after it once it is done. */
  end?: string;
};

export type StepView = {
  deed: Deed;
  icon: StepIcon;
  verb: string;
  detail: string;
  isCode: boolean;
  isRunning: boolean;
  hasFailed: boolean;
  /** How it went, when that isn't plain. */
  end: string | undefined;
  lines: { added: number; removed: number } | undefined;
};

type Arguments = NonNullable<ToolActivity['arguments']>;

const textOf = (from: Arguments, name: string) => {
  const value = from[name];

  return typeof value === 'string' ? value : '';
};

const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ');
const bareUrl = (url: string) => url.replace(/^https?:\/\/(?:www\.)?/, '').replace(/\/$/, '');

/** `create_issue` and `createIssue` as words. */
function asWords(name: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();

  return words.charAt(0).toUpperCase() + words.slice(1);
}

const nameOf = (server: string) => asWords(server.replace(/(?:[-_ ]?mcp|[-_ ]server)+$/i, ''));

function wordsOf(name: string, args: Arguments): Words {
  const path = { detail: textOf(args, 'path'), isCode: true };

  switch (name) {
    case 'bash':
      return args.background === true
        ? {
            deed: 'run',
            icon: 'terminal',
            did: 'Started',
            doing: 'Starting',
            tried: 'Tried to start',
            detail: textOf(args, 'command'),
            isCode: true,
            end: 'Runs in the background',
          }
        : {
            deed: 'run',
            icon: 'terminal',
            did: 'Ran',
            doing: 'Running',
            tried: 'Tried to run',
            detail: textOf(args, 'command'),
            isCode: true,
          };
    case 'read':
      return { deed: 'read', icon: 'file', did: 'Read', doing: 'Reading', tried: 'Tried to read', ...path };
    case 'write':
      return { deed: 'change', icon: 'edit', did: 'Wrote', doing: 'Writing', tried: 'Tried to write', ...path };
    case 'edit':
      return { deed: 'change', icon: 'edit', did: 'Changed', doing: 'Changing', tried: 'Tried to change', ...path };
    case 'web_search':
      return {
        deed: 'search',
        icon: 'web',
        did: 'Searched for',
        doing: 'Searching for',
        tried: 'Tried to search for',
        detail: textOf(args, 'query'),
      };
    case 'web_fetch': {
      const urls = Array.isArray(args.urls) ? args.urls.filter((url) => typeof url === 'string') : [];

      return {
        deed: 'open',
        icon: 'web',
        did: 'Opened',
        doing: 'Opening',
        tried: 'Tried to open',
        detail: urls.map(bareUrl).join(', '),
      };
    }
    case 'git_clone':
      return {
        deed: 'clone',
        icon: 'git',
        did: 'Cloned',
        doing: 'Cloning',
        tried: 'Tried to clone',
        detail: bareUrl(textOf(args, 'url')).replace(/^github\.com\//, ''),
      };
    case 'git_set_base_repo':
      return {
        deed: 'other',
        icon: 'git',
        did: 'Moved to',
        doing: 'Moving to',
        tried: 'Tried to move to',
        detail: bareUrl(textOf(args, 'url')).replace(/^github\.com\//, ''),
      };
    case 'skill':
      return {
        deed: 'other',
        icon: 'skill',
        did: 'Used the skill',
        doing: 'Reading the skill',
        tried: 'Tried to use the skill',
        detail: textOf(args, 'name'),
      };
    case 'show_html':
      return {
        deed: 'other',
        icon: 'page',
        did: 'Showed',
        doing: 'Making',
        tried: 'Tried to show',
        detail: textOf(args, 'title'),
      };
    case 'delegate_task':
      return {
        deed: 'delegate',
        icon: 'subagent',
        did: 'Subagent',
        doing: 'Subagent',
        tried: 'Tried to start a subagent',
        detail: textOf(args, 'title'),
      };
    case 'set_environment_variable':
      return {
        deed: 'other',
        icon: 'key',
        did: 'Set',
        doing: 'Setting',
        tried: 'Tried to set',
        detail: textOf(args, 'name'),
        isCode: true,
      };
    case 'request_network_secret':
      return {
        deed: 'other',
        icon: 'key',
        did: 'Asked for',
        doing: 'Asking for',
        tried: 'Tried to ask for',
        detail: textOf(args, 'name'),
        isCode: true,
      };
    case 'tool_call': {
      const server = textOf(args, 'server');
      const tool = asWords(textOf(args, 'tool'));
      if (server === '')
        return {
          deed: 'other',
          icon: 'tool',
          did: 'Used a tool',
          doing: 'Using a tool',
          tried: 'Tried to use a tool',
          detail: tool,
        };
      const of = nameOf(server);

      return {
        deed: 'other',
        icon: 'plug',
        did: `Used ${of}`,
        doing: `Using ${of}`,
        tried: `Tried to use ${of}`,
        detail: tool,
      };
    }
    default: {
      const plain = PLAIN[name];
      const [icon, did, doing, tried] = plain ?? ['tool', 'Used', 'Using', 'Tried to use'];

      return { deed: 'other', icon, did, doing, tried, detail: plain ? '' : asWords(name) };
    }
  }
}

/** Calls whose arguments are only IDs, which say nothing to a person. */
const PLAIN: Partial<Record<string, readonly [StepIcon, string, string, string]>> = {
  ask_user_question: ['tool', 'Asked you', 'Asking you', 'Tried to ask you'],
  bash_output: ['terminal', 'Looked at a command', 'Looking at a command', 'Tried to look at a command'],
  bash_stop: ['terminal', 'Stopped a command', 'Stopping a command', 'Tried to stop a command'],
  model_list: ['tool', 'Looked up the models', 'Looking up the models', 'Tried to look up the models'],
  task_cancel: ['subagent', 'Stopped a subagent', 'Stopping a subagent', 'Tried to stop a subagent'],
  task_status: ['subagent', 'Checked on the subagents', 'Checking on the subagents', 'Tried to check on the subagents'],
  thread_list: ['tool', 'Looked through your chats', 'Looking through your chats', 'Tried to look through your chats'],
  thread_read: ['tool', 'Read another chat', 'Reading another chat', 'Tried to read another chat'],
  thread_send: ['tool', 'Wrote to another chat', 'Writing to another chat', 'Tried to write to another chat'],
  tool_search: ['tool', 'Looked for a tool', 'Looking for a tool', 'Tried to look for a tool'],
};

const has = <K extends string>(value: unknown, key: K): value is Record<K, unknown> =>
  typeof value === 'object' && value !== null && key in value;

/** The exit code of a command that ended by itself. */
function exitCodeOf({ structuredOutput }: ToolActivity) {
  return has(structuredOutput, 'exitCode') && typeof structuredOutput.exitCode === 'number'
    ? structuredOutput.exitCode
    : undefined;
}

/** The change a call made to a file, as Git writes one. */
export function patchOf({ details }: Pick<ToolActivity, 'details'>) {
  return has(details, 'patch') && typeof details.patch === 'string' ? details.patch : undefined;
}

/** The page that a call shows, when it does. */
export function pageOf({ name, outcome, details }: ToolActivity) {
  return name === 'show_html' &&
    outcome.kind === 'succeeded' &&
    has(details, 'pageId') &&
    typeof details.pageId === 'string'
    ? details.pageId
    : undefined;
}

export function countLines(patch: string) {
  // What comes before the first `@@` names the file, in lines that start the same.
  const lines = patch.slice(Math.max(0, patch.indexOf('\n@@'))).split('\n');

  return {
    added: lines.filter((line) => line.startsWith('+')).length,
    removed: lines.filter((line) => line.startsWith('-')).length,
  };
}

const LONGEST_END = 90;

/** The first sentence of why a call failed. */
function briefly(message: string) {
  const [line = ''] = message.trim().split('\n');
  const first = /^.+?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  const short = first.replace(/[.]$/, '');

  return short.length > LONGEST_END ? `${short.slice(0, LONGEST_END).trimEnd()}…` : short;
}

export function viewOf(tool: ToolActivity): StepView {
  const { name, outcome } = tool;
  const words = wordsOf(name, tool.arguments ?? {});
  const isRunning = outcome.kind === 'pending' || outcome.kind === 'running';
  const exitCode = exitCodeOf(tool);
  // It did run, and said how that went.
  const hasExited = exitCode !== undefined && exitCode !== 0;
  const hasFailed = hasExited || outcome.kind === 'failed' || outcome.kind === 'unavailable';
  const patch = patchOf(tool);

  const end = () => {
    if (hasExited) return `Exit code ${exitCode}`;

    switch (outcome.kind) {
      case 'failed':
        return briefly(outcome.message);
      case 'unavailable':
        return briefly(outcome.reason);
      case 'interrupted':
        return 'Stopped';
      case 'uncertain':
        return 'May still be running';
      case 'succeeded':
        return words.end;
      case 'pending':
      case 'running':
        return undefined;
    }
  };

  const verb = () => {
    if (isRunning) return words.doing;

    return hasFailed && !hasExited ? words.tried : words.did;
  };

  return {
    deed: words.deed,
    icon: words.icon,
    verb: verb(),
    detail: oneLine(words.detail ?? ''),
    isCode: words.isCode === true,
    isRunning,
    hasFailed,
    end: end(),
    lines: patch === undefined ? undefined : countLines(patch),
  };
}

/** What a call printed or answered, as far as that is kept. */
export function outputOf({ outcome }: ToolActivity) {
  switch (outcome.kind) {
    case 'pending':
      return '';
    case 'running':
    case 'succeeded':
      return outcome.output ?? '';
    case 'failed':
      return [outcome.output, outcome.message].filter(Boolean).join('\n\n');
    case 'unavailable':
      return outcome.reason;
    case 'interrupted':
    case 'uncertain':
      return [outcome.output, outcome.reason].filter(Boolean).join('\n\n');
  }
}

const some = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);

const CLAUSES: Record<Deed, (count: number) => string> = {
  change: (count) => `changed ${some(count, 'a file', 'files')}`,
  run: (count) => `ran ${some(count, 'a command', 'commands')}`,
  read: (count) => `read ${some(count, 'a file', 'files')}`,
  search: (count) => `ran ${some(count, 'a search', 'searches')}`,
  open: (count) => `opened ${some(count, 'a page', 'pages')}`,
  clone: (count) => `cloned ${some(count, 'a repository', 'repositories')}`,
  delegate: (count) => `started ${some(count, 'a subagent', 'subagents')}`,
  other: (count) => `used ${some(count, 'a tool', 'tools')}`,
};

/** What says most about some work, first. */
const WEIGHT: readonly Deed[] = ['change', 'delegate', 'run', 'search', 'open', 'read', 'clone', 'other'];
const MOST_CLAUSES = 3;

function joined(clauses: readonly string[]) {
  const last = clauses.at(-1) ?? '';
  const sentence = clauses.length > 1 ? `${clauses.slice(0, -1).join(', ')} and ${last}` : last;

  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** What these calls did, in one sentence, in the order it was begun. */
export function summaryOf(views: readonly StepView[]) {
  if (views.length === 0) return 'Thought';
  const only = views.length === 1 ? views[0] : undefined;
  if (only?.deed === 'other') return only.detail && !only.isCode ? `${only.verb} ${only.detail}` : only.verb;

  const byDeed = Map.groupBy(views, ({ deed }) => deed);

  // A file that was read twice is one file.
  const counted = [...byDeed].map(([deed, those]) => ({
    deed,
    count: ['read', 'change'].includes(deed) ? new Set(those.map(({ detail }) => detail)).size : those.length,
  }));

  if (counted.length <= MOST_CLAUSES) return joined(counted.map(({ deed, count }) => CLAUSES[deed](count)));

  const heaviest = new Set(WEIGHT.filter((deed) => byDeed.has(deed)).slice(0, MOST_CLAUSES - 1));
  const shown = counted.filter(({ deed }) => heaviest.has(deed));
  const rest = counted.filter(({ deed }) => !heaviest.has(deed)).reduce((sum, { count }) => sum + count, 0);

  return joined([...shown.map(({ deed, count }) => CLAUSES[deed](count)), `did ${rest} other things`]);
}

/** A length of time in its two largest units. */
export function lasted(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);

  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

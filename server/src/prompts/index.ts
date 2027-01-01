import { promptView } from '../environments/environments.ts';
import { branchSuffix } from '../git/repos.ts';
import type { Entry, Notice } from '../harness/entries.ts';
import type { SessionStore } from '../harness/session-store.ts';
import { isSubagent } from '../harness/threads.ts';
import { through } from '../harness/tool-call.ts';
import environmentNotes from './environment.md' with { type: 'text' };
import system from './system.md' with { type: 'text' };
import title from './title.md' with { type: 'text' };
import bash from './tools/bash.md' with { type: 'text' };
import edit from './tools/edit.md' with { type: 'text' };
import read from './tools/read.md' with { type: 'text' };
import write from './tools/write.md' with { type: 'text' };

export const toolDescriptions = {
  bash: bash.trim(),
  edit: edit.trim(),
  read: read.trim(),
  write: write.trim(),
};

/** Only the chat a person talks to has the tool that asks them for a key's hosts. */
const networkNotes = (isForSubagent: boolean): string =>
  environmentNotes
    .trim()
    .replace(
      '{{ASK_FOR_HOSTS}}',
      isForSubagent
        ? 'end your work with a report that names the key, the hosts and the header: only the agent that gave you your task can ask the user for them.'
        : 'use `request_network_secret`: find its arguments with `tool_search` and run it with `tool_call`.',
    )
    .replace(
      '{{CORRECT_HEADER}}',
      isForSubagent
        ? 'report the right one the same way'
        : 'call the tool again with the right one, which applies at once',
    );

/** The session's environment, by name only: the model never gets a value. */
function environmentSection(store: SessionStore): string | undefined {
  const { environment: name } = store.requireSession();

  if (!name) return undefined;
  const { variables, networkSecrets } = promptView(store.db, name);

  const isForSubagent = isSubagent(store);

  const howToSet = isForSubagent
    ? 'only the agent that gave you your task can set or remove one.'
    : `set or remove a normal variable with ${through('set_environment_variable', { name: '…', value: '…' })}, which applies to commands started after it.`;

  const lines = [
    `This session uses the environment \`${name}\`. Its values are env vars in commands you start; ${howToSet}`,
    `Normal variables: ${variables.length > 0 ? variables.map((variable) => `\`${variable}\``).join(', ') : 'none'}.`,
  ];

  if (networkSecrets.length === 0) return lines.join('\n');

  const secrets = networkSecrets.map(
    (secret) =>
      `- \`${secret.name}\`: ${secret.hosts.length > 0 ? `${secret.hosts.join(', ')} (\`${secret.header}\`)` : 'no host yet'}`,
  );

  return [
    ...lines,
    'Network secrets, the hosts they work for and the header each goes in:',
    ...secrets,
    '',
    networkNotes(isForSubagent),
  ].join('\n');
}

const NO_ENVIRONMENT = 'This session has no environment any more: commands you start get none of its values.';

const section = (name: string, text: string) => `<${name}>\n${text}\n</${name}>`;

/** What each request to the model starts with. It never changes in a session, or the model's cache would be lost. */
export const systemPrompt = (sessionId: string): string =>
  section('cloud-swe', system.trim().replaceAll('{{SESSION_SHORT_ID}}', branchSuffix(sessionId)));

/** The environment, when the model hasn't been told of it, or it changed since. */
export function environmentDue(store: SessionStore, context: readonly Entry[]): Notice[] {
  const told = context.flatMap((entry) =>
    entry.kind === 'notice' && entry.notice.source === 'environment' ? [entry.notice.text] : [],
  );
  const last = told.at(-1);
  const environment = environmentSection(store) ?? (last && NO_ENVIRONMENT);

  if (environment === undefined) return [];
  const text = section('environment', environment);

  if (last?.endsWith(text)) return [];

  return [{ source: 'environment', text: last ? `The environment changed. It is now:\n${text}` : text }];
}

/** The system prompt of the request that titles a session from its first message (`writeTitle` in `server/src/sessions/title.ts`). */
export const titlePrompt = title.trim();

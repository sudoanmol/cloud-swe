import type { Env } from '../env.ts';
import { promptView } from '../environments/environments.ts';
import { branchSuffix } from '../git/repos.ts';
import type { Entry, Notice } from '../harness/entries.ts';
import type { SessionStore } from '../harness/session-store.ts';
import environmentNotes from './environment.md' with { type: 'text' };
import system from './system.md' with { type: 'text' };
import title from './title.md' with { type: 'text' };
import bashEnds from './tools/bash-ends.md' with { type: 'text' };
import bash from './tools/bash.md' with { type: 'text' };
import edit from './tools/edit.md' with { type: 'text' };
import glob from './tools/glob.md' with { type: 'text' };
import grep from './tools/grep.md' with { type: 'text' };
import read from './tools/read.md' with { type: 'text' };
import write from './tools/write.md' with { type: 'text' };

export const toolDescriptions = {
  bash: bash.trim(),
  bashEnds: bashEnds.trim(),
  edit: edit.trim(),
  glob: glob.trim(),
  grep: grep.trim(),
  read: read.trim(),
  write: write.trim(),
};

/** The session's environment, by name only: the model never gets a value. */
function environmentSection(store: SessionStore): string | undefined {
  const { environment: name } = store.requireSession();

  if (!name) return undefined;
  const { variables, networkSecrets } = promptView(store.db, name);

  const lines = [
    `This session uses the environment \`${name}\`. Its values are env vars in commands you start; set or remove a normal variable with \`set_environment_variable\`, which applies to commands started after it.`,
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
    environmentNotes.trim(),
  ].join('\n');
}

const section = (name: string, text: string) => `<${name}>\n${text}\n</${name}>`;

const PARALLEL =
  "# Calling tools\n\nWhen you need several things that don't depend on each other, such as files to read or searches to run, ask for all of them in one message. They run at the same time, and each message you save makes the work faster and cheaper.";

/** What each request to the model starts with. It never changes in a session, or the model's cache would be lost. */
export function systemPrompt(sessionId: string, ideas: Env['HARNESS_TRY']): string {
  const text = system.trim().replaceAll('{{SESSION_SHORT_ID}}', branchSuffix(sessionId));

  return section('cloud-swe', ideas.includes('parallel') ? `${text}\n\n${PARALLEL}` : text);
}

/** The environment, when the model hasn't been told of it, or it changed since. */
export function environmentDue(store: SessionStore, context: readonly Entry[]): Notice[] {
  const environment = environmentSection(store);

  if (environment === undefined) return [];
  const text = section('environment', environment);
  const told = context.flatMap((entry) =>
    entry.kind === 'notice' && entry.notice.source === 'environment' ? [entry.notice.text] : [],
  );
  const last = told.at(-1);

  if (last?.endsWith(text)) return [];

  return [{ source: 'environment', text: last ? `The environment changed. It is now:\n${text}` : text }];
}

/** The system prompt of the request that titles a session from its first message (`writeTitle` in `server/src/sessions/title.ts`). */
export const titlePrompt = title.trim();

/**
 * Path: server/src/prompts/index.ts
 * Used by: server/src/sessions/title.ts, server/src/tools/registry.ts.
 * Purpose: The system prompt sections, built-in tool descriptions and the session title prompt. The prose lives in Markdown so it can be read and iterated on directly.
 */

import { promptView } from '../environments.ts';
import { branchSuffix } from '../repos.ts';
import type { SessionStore } from '../session-store.ts';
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

/** The session's environment, by name only: values never enter the prompt. */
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

/** Both are re-rendered before each request, so an edit to the session's environment shows on the next one. */
export const promptSections = (store: SessionStore) => [
  { key: 'cloud-swe', render: () => system.trim().replaceAll('{{SESSION_SHORT_ID}}', branchSuffix(store.id)) },
  { key: 'environment', render: () => environmentSection(store) },
];

/** The system prompt of the request that titles a session from its first message (`writeTitle` in `server/src/sessions/title.ts`). */
export const titlePrompt = title.trim();

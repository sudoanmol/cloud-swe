import { ENVIRONMENT_LIMITS, SecretName, VariableValue } from '@cloud-swe/protocol/environments';
import { defineTool } from '@earendil-works/pi-durable';
import { nullable, obj, opt, str } from '@earendil-works/pi-schema';

import type { SessionStore } from '../core/session-store.ts';
import { renderMessage } from '../lib/errors.ts';
import { deterministicUuid } from '../lib/ids.ts';
import { invalid, text } from '../lib/tool-result.ts';
import { setVariable } from './environments.ts';

const DESCRIPTION = `Set or remove a normal variable in this session's environment. It is shared with the user and with every session that uses the environment, and it reaches commands started after this call; a process that is already running, such as a dev server, keeps its old value until restarted. Omit value or pass null to remove it. Values are visible to the user and the transcript: never store a production secret. Network secrets can't be set here; ask the user for one.`;

const parameters = obj({
  name: str({
    description: 'An env var name, such as DATABASE_URL',
    maxLength: ENVIRONMENT_LIMITS.secretNameLength,
  }),
  value: opt(
    nullable(str({ maxLength: ENVIRONMENT_LIMITS.variableBytes }), {
      description: 'The new value; null or omitted removes the variable',
    }),
  ),
});

export function environmentTool(store: SessionStore) {
  return defineTool({
    name: 'set_environment_variable',
    description: DESCRIPTION,
    parameters,
    // A receipt written with the change, keyed by this call, makes a replay a no-op that can't undo a newer edit.
    replay: 'safe',
    async execute(args, api) {
      const session = store.requireSession();

      if (!session.environment) return text(renderMessage('no_environment'), true);
      const name = SecretName.safeParse(args.name);

      if (!name.success) return text(invalid(name.error, 'name'), true);
      const parsed = VariableValue.nullable().safeParse(args.value ?? null);

      if (!parsed.success) return text(invalid(parsed.error, 'value'), true);
      const value = parsed.data;

      const result = setVariable(
        store.db,
        session.environment,
        name.data,
        value,
        { kind: 'session', sessionId: session.id },
        deterministicUuid(`environment-variable:${session.id}:${api.callId}`),
      );

      if (!result.ok) return text(renderMessage(result.code), true);

      return text(
        value !== null
          ? `Set ${name.data} in ${session.environment}. Commands started from now on see the new value; running ones keep the old one.`
          : `Removed ${name.data} from ${session.environment}. Commands started from now on won't have it.`,
      );
    },
  });
}

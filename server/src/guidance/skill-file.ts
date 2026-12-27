import { z } from 'zod';

import type { Skill } from '../harness/session-store.ts';

/** What a skill may be called: its folder's name, which goes into paths and commands. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const Head = z.object({ description: z.string(), 'disable-model-invocation': z.boolean().default(false) });

/** The head of a `SKILL.md`. Many aren't quite YAML, such as one with a colon in its description: those are read by line. */
function headOf(text: string): z.infer<typeof Head> {
  const [, head = ''] = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text) ?? [];
  const line = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(head)?.[1]?.trim();

  try {
    return Head.parse(Bun.YAML.parse(head));
  } catch {
    return {
      description: line('description') ?? '',
      'disable-model-invocation': line('disable-model-invocation') === 'true',
    };
  }
}

/** What the list says of a skill, from its `SKILL.md`. */
export function parseSkill(name: string, text: string): Skill {
  const { description, 'disable-model-invocation': isUnlisted } = headOf(text);

  return { name, description: description.replace(/\s+/g, ' ').trim(), listed: !isUnlisted };
}

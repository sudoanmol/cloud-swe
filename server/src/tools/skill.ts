import { z } from 'zod';

import { type Guidance, SKILL_BYTES } from '../guidance/guidance.ts';
import { cutTo } from '../guidance/repo-files.ts';
import { defineTool } from '../harness/tools.ts';
import { text } from '../lib/tool-result.ts';

export const skillTool = (guidance: Guidance) =>
  defineTool({
    name: 'skill',
    description:
      'Load the instructions of a skill, by its name in the list of skills. When a message of the user starts with `/name`, load the skill of that name first, also when it is not in the list.',
    parameters: z.object({ name: z.string().describe('Name of the skill, without a slash') }),
    replay: 'safe',
    async execute({ name }, { conversationId, signal }) {
      const skill = await guidance.skill(name, conversationId, signal);

      if (!skill) return text(`There is no skill ${name}. Skills: ${guidance.names().join(', ') || 'none'}`, true);
      const loaded = await guidance.load(skill, signal);

      if (!loaded) return text(`The skill ${name} is no longer in the repository`, true);
      const folder = loaded.folder ? ` folder="${loaded.folder}"` : '';

      return { output: `<skill name="${name}"${folder}>\n${cutTo(loaded.text, SKILL_BYTES)}\n</skill>`, isWhole: true };
    },
  });

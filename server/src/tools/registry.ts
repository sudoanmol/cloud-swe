import { backgroundTools } from '../commands/background-tools.ts';
import { secretRequestTool } from '../environments/secret-requests.ts';
import { environmentTool } from '../environments/variable-tool.ts';
import { baseRepoTool, cloneTool } from '../git/tools.ts';
import type { Guidance } from '../guidance/guidance.ts';
import { delegateTool, modelTool, taskTools, threadTools } from '../harness/orchestrator.ts';
import { isSubagent } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { Tool } from '../harness/tools.ts';
import { bashTool } from './bash.ts';
import { editTool } from './files/edit.ts';
import { readTool } from './files/read.ts';
import { writeTool } from './files/write.ts';
import { pairedTools, type RareTools } from './pair.ts';
import { questionTool } from './questions.ts';
import { showHtmlTool } from './show-html.ts';
import { skillTool } from './skill.ts';
import { webTools } from './web/web-tools.ts';

/** What an agent needs rarely, by what it is for. */
function rareTools(host: ToolHost): RareTools[] {
  const shared = [
    { to: 'read, wait for, list or stop background commands', tools: backgroundTools(host) },
    {
      to: 'list, read or write to other chats (sessions), and to read what you no longer have of your own',
      tools: threadTools(host),
    },
  ];

  // A subagent makes none of its own. The person isn't watching it, and what it set in the environment would reach every
  // chat that uses it, so it asks its parent.
  if (isSubagent(host.store)) return shared;

  return [
    ...shared,
    {
      to: 'look at or stop your subagents, or list the models they can run at',
      tools: [...taskTools(host), modelTool(host)],
    },
    {
      to: 'set an environment variable, or ask the user for an API key or where one may go',
      tools: [environmentTool(host.store), secretRequestTool(host)],
    },
    { to: 'change the base repository', tools: [baseRepoTool(host)] },
  ];
}

/** Every tool of a chat, always in the same order: the model's cache holds the list. */
export function toolsOf(host: ToolHost, guidance: Guidance): Tool[] {
  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();
  const web = firecrawlKey ? webTools(host, firecrawlKey) : [];

  return [
    guidance.guided(readTool(host)),
    guidance.guided(writeTool(host)),
    guidance.guided(editTool(host)),
    guidance.guided(bashTool(host)),
    ...web,
    // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (environments/sync.ts).
    cloneTool(host),
    skillTool(guidance),
    ...(isSubagent(host.store) ? [] : [questionTool(host), showHtmlTool(host), delegateTool(host)]),
    ...pairedTools(host, rareTools(host)),
  ];
}

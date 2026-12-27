import { backgroundTools } from '../commands/background-tools.ts';
import { secretRequestTool } from '../environments/secret-requests.ts';
import { environmentTool } from '../environments/variable-tool.ts';
import { pullTool } from '../git/handover.ts';
import { repoTools } from '../git/tools.ts';
import type { Guidance } from '../guidance/guidance.ts';
import { orchestrationTools } from '../harness/orchestrator.ts';
import { isSubagent } from '../harness/threads.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { Tool } from '../harness/tools.ts';
import { bashTool } from './bash.ts';
import { editTool } from './files/edit.ts';
import { readTool } from './files/read.ts';
import { writeTool } from './files/write.ts';
import { questionTool } from './questions.ts';
import { skillTool } from './skill.ts';
import { todoTool } from './todo.ts';
import { webTools } from './web/web-tools.ts';

/** Every tool of a chat, always in the same order: the model's cache holds the list. */
export function toolsOf(host: ToolHost, guidance: Guidance): Tool[] {
  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();
  const web = firecrawlKey ? webTools(host, firecrawlKey) : [];

  return [
    guidance.guided(readTool(host)),
    guidance.guided(writeTool(host)),
    guidance.guided(editTool(host)),
    guidance.guided(bashTool(host)),
    ...backgroundTools(host),
    ...web,
    // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (environments/sync.ts).
    ...repoTools(host),
    skillTool(guidance),
    todoTool(host.transcript),
    // The person isn't watching a subagent, which asks its parent instead. So it does for a variable, which every chat
    // with the environment would get.
    ...(isSubagent(host.store) ? [] : [environmentTool(host.store), questionTool(host), secretRequestTool(host)]),
    ...orchestrationTools(host),
    ...(isSubagent(host.store) ? [] : [pullTool(host)]),
  ];
}

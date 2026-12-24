import { backgroundTools } from '../commands/background-tools.ts';
import { secretRequestTool } from '../environments/secret-requests.ts';
import { environmentTool } from '../environments/variable-tool.ts';
import { pullTool } from '../git/handover.ts';
import { repoTools } from '../git/tools.ts';
import type { Guidance } from '../guidance/guidance.ts';
import { isSubagent, orchestrationTools } from '../harness/orchestrator.ts';
import type { ToolHost } from '../harness/tool-host.ts';
import type { Tool } from '../harness/tools.ts';
import { bashTool } from './bash.ts';
import { editTool } from './files/edit.ts';
import { readTool } from './files/read.ts';
import { searchTools } from './files/search.ts';
import { FileTurns, writeTool } from './files/write.ts';
import { questionTool } from './questions.ts';
import { skillTool } from './skill.ts';
import { todoTool } from './todo.ts';
import { webTools } from './web/web-tools.ts';

/** Every tool of a chat, always in the same order: the model's cache holds the list. */
export function toolsOf(host: ToolHost, guidance: Guidance): Tool[] {
  const turns = new FileTurns();
  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();

  return [
    guidance.guided(readTool(host)),
    guidance.guided(writeTool(host, turns)),
    guidance.guided(editTool(host, turns)),
    guidance.guided(bashTool(host)),
    ...(host.env.HARNESS_TRY.includes('search') ? searchTools(host).map((tool) => guidance.guided(tool)) : []),
    ...backgroundTools(host),
    ...(firecrawlKey ? webTools(host, firecrawlKey) : []),
    // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (environments/sync.ts).
    ...repoTools(host),
    skillTool(guidance),
    todoTool(host.transcript),
    environmentTool(host.store),
    // The person isn't watching a subagent, which asks its parent instead.
    ...(isSubagent(host) ? [] : [questionTool(host), secretRequestTool(host)]),
    ...orchestrationTools(host),
    ...(isSubagent(host) ? [] : [pullTool(host)]),
  ];
}

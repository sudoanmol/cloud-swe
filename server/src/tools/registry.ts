import { backgroundTools } from '../commands/background-tools.ts';
import { secretRequestTool } from '../environments/secret-requests.ts';
import { environmentTool } from '../environments/variable-tool.ts';
import { pullTool } from '../git/handover.ts';
import { repoTools } from '../git/tools.ts';
import type { Guidance } from '../guidance/guidance.ts';
import { orchestrationTools } from '../harness/orchestrator.ts';
import { isScout, isSubagent } from '../harness/threads.ts';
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

/**
 * The tools of a subagent that only reads. Two agents share its sandbox, so none of them may change a file of the parent's: only a long web page is saved, among the server's own files. MCP
 * servers' are left out as well, because nothing says for certain which of those change something.
 */
const scoutTools = (host: ToolHost, guidance: Guidance, web: Tool[]): Tool[] => [
  guidance.guided(readTool(host)),
  ...searchTools(host),
  ...web,
  skillTool(guidance),
  todoTool(host.transcript),
  ...orchestrationTools(host),
];

/** Every tool of a chat, always in the same order: the model's cache holds the list. */
export function toolsOf(host: ToolHost, guidance: Guidance): Tool[] {
  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();
  const web = firecrawlKey ? webTools(host, firecrawlKey) : [];

  if (isScout(host.store)) return scoutTools(host, guidance, web);
  const turns = new FileTurns();

  return [
    guidance.guided(readTool(host)),
    guidance.guided(writeTool(host, turns)),
    guidance.guided(editTool(host, turns)),
    guidance.guided(bashTool(host)),
    ...backgroundTools(host),
    ...web,
    // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (environments/sync.ts).
    ...repoTools(host),
    skillTool(guidance),
    todoTool(host.transcript),
    environmentTool(host.store),
    // The person isn't watching a subagent, which asks its parent instead.
    ...(isSubagent(host.store) ? [] : [questionTool(host), secretRequestTool(host)]),
    ...orchestrationTools(host),
    ...(isSubagent(host.store) ? [] : [pullTool(host)]),
  ];
}

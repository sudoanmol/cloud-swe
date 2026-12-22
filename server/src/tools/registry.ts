/**
 * Path: server/src/tools/registry.ts
 * Used by: server/src/sessions/host.ts.
 * Purpose: Defines the tools Pi can call (read, write, edit, bash, web search/fetch, git, questions, environment, codemode) and routes bash to the command lifecycle.
 */

import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import { createRegistry, type ToolRegistration } from '@earendil-works/pi-durable';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';

import { repoTools } from '../git/tools.ts';
import { promptSections, toolDescriptions } from '../prompts/index.ts';
import { assertResolvedCommands } from '../sandbox/command-lifecycle.ts';
import { executeCommand } from '../sandbox/commands.ts';
import { environment } from '../sandbox/environment.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { backgroundTools } from './background.ts';
import { environmentTool } from './environment.ts';
import { imageHooks, type ImageStore } from './images.ts';
import { questionTool } from './questions.ts';
import { scriptTool } from './scripts.ts';
import { secretRequestTool } from './secret-requests.ts';
import { todoTool } from './todo.ts';
import { saveWebOutput } from './web-output.ts';
import { webTools } from './web.ts';

/**
 * `read` passes an image through as it is, whatever its size: nothing is resized on our side. Its result is stored as
 * an attachment, and a model request carries a note in place of one the model would refuse (sessions/image-refs.ts).
 * Another type, such as BMP, is refused.
 */
const unchangedImages: ImageProcessor = {
  prepare: async (bytes, mimeType) =>
    ImageMediaType.safeParse(mimeType).success ? { data: Buffer.from(bytes).toString('base64'), mimeType } : undefined,
};

export function toolRegistry(host: ToolHost, images: ImageStore) {
  const registry = createRegistry();

  registry.install({
    name: 'cloud-swe',
    sections: promptSections(host.store),
  });
  const bash = createBashTool();
  const read = { ...createReadTool({ images: unchangedImages }), description: toolDescriptions.read };
  const write = { ...createWriteTool(), description: toolDescriptions.write };
  const edit = { ...createEditTool(), description: toolDescriptions.edit };

  const wrappedBash: typeof bash = {
    ...bash,
    description: toolDescriptions.bash,
    // Only the application wrapper replays: it reattaches to the saved UUID job, not to the shell command.
    replay: 'safe',
    async execute(args, api, context) {
      const workspace = await toolWorkspace(host);

      const env = await environment(host, (command, options, ctx) =>
        executeCommand(host, workspace, api, command, options, ctx),
      );

      return bash.execute(args, { ...api, env }, context);
    },
  };

  const assertCommandsResolved = (original: ToolRegistration): ToolRegistration => ({
    ...original,
    async execute(args, api, context) {
      await assertResolvedCommands(host);

      return original.execute(args, api, context);
    },
  });

  registry.install({
    name: 'coding-tools',
    tools: [read, write, edit, wrappedBash, ...backgroundTools(host)],
    wraps: [write, edit].map(({ name }) => ({ kind: 'tool', tool: name, wrap: assertCommandsResolved })),
  });

  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();

  if (firecrawlKey) {
    registry.install({
      name: 'web-tools',
      tools: webTools(firecrawlKey, (callId, text) => saveWebOutput(host, callId, text)),
    });
  }

  // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (sandbox/sync.ts).
  registry.install({ name: 'git', tools: repoTools(host) });

  registry.install({ name: 'interaction', tools: [todoTool, questionTool(host.store)] });

  registry.install({ name: 'environment', tools: [environmentTool(host.store), secretRequestTool(host.store)] });

  registry.install(scriptTool(host, images));

  // No base64 image reaches Pi's storage: each is stored as an attachment first.
  registry.install(imageHooks(images));

  return registry;
}

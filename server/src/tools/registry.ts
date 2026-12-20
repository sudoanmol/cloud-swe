/**
 * Path: server/src/tools/registry.ts
 * Used by: server/src/sessions/thread.ts.
 * Purpose: Defines the tools Pi can call (read, write, edit, bash, web search/fetch, codemode) and routes bash to the command lifecycle.
 */

import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import { RemoteCodemodeSandbox } from '@earendil-works/pi-codemode/portable';
import { createRegistry, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';

import { repoTools } from '../git/tools.ts';
import { promptSections, toolDescriptions } from '../prompts/index.ts';
import { projectContextSection } from '../prompts/project-context.ts';
import { assertResolvedCommands, interruptCommand } from '../sandbox/command-lifecycle.ts';
import { commandOperations } from '../sandbox/command-records.ts';
import { executeCommand } from '../sandbox/commands.ts';
import { environment } from '../sandbox/environment.ts';
import { type ToolHost, toolWorkspace } from '../sandbox/host.ts';
import { backgroundTools } from './background.ts';
import { environmentTool } from './environment.ts';
import { imageHooks, imageSandbox, type ImageStore } from './images.ts';
import { questionTool } from './questions.ts';
import { secretRequestTool } from './secret-requests.ts';
import { todoTool } from './todo.ts';
import { saveWebOutput } from './web-output.ts';
import { webTools } from './web.ts';

/**
 * `read` passes an image through as it is, whatever its size: nothing is resized on our side. Its result is stored as
 * an attachment, and a model request carries a note in place of one the model would refuse (sessions/attachments.ts).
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
    sections: promptSections(host),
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
    wraps: [write, edit].map(({ name }) => ({ tool: name, wrap: assertCommandsResolved })),
  });

  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();

  if (firecrawlKey) {
    registry.install({
      name: 'web-tools',
      tools: webTools(firecrawlKey, (callId, text) => saveWebOutput(host, callId, text)),
    });
  }

  // There is no git_push: agents push with git through the proxy.
  registry.install({ name: 'git', tools: repoTools(host) });

  registry.install({ name: 'interaction', tools: [todoTool, questionTool(host)] });

  registry.install({ name: 'environment', tools: [environmentTool(host), secretRequestTool(host)] });

  const codemode = createCodemodeExtension({
    sandbox: imageSandbox(
      new RemoteCodemodeSandbox({
        remote: () => host.env.CODEMODE.get(host.env.CODEMODE.newUniqueId()),
        memoryLimitBytes: 32 * 1024 * 1024,
      }),
      images,
    ),
    models: false,
  });

  registry.install({
    ...codemode,
    tools: codemode.tools?.map((tool): ToolRegistration => ({
      ...tool,
      async execute(args, api, context) {
        const result = await tool.execute(args, api, context);
        await stopNestedCommands(host, api);

        return result;
      },
    })),
  });

  // No base64 image reaches Pi's storage: each is stored as an attachment first.
  registry.install(imageHooks(images));

  // Last, because this section comes and goes with a repository's files: Pi appends a new last section in place, but
  // one that appears before others makes it send every section again.
  registry.install({ name: 'project-context', sections: [projectContextSection(host)] });

  return registry;
}

/**
 * A script that returned must not leave a command it started running in the sandbox. A script that throws is left
 * alone: Pi replays an interrupted script later, and the replay reattaches to the commands it started.
 * Pi gives a nested call the ID `<parent call ID>/<key>`.
 */
async function stopNestedCommands(host: ToolHost, api: ToolExecutionApi) {
  const children = (await commandOperations(host)).filter((op) => op.toolCallId.startsWith(`${api.callId}/`));

  if (children.length === 0) return;
  const workspace = await toolWorkspace(host);
  const stopped = await Promise.all(children.map((op) => interruptCommand(host, workspace, op)));

  if (!stopped.every(Boolean))
    api.diagnostic({
      severity: 'error',
      code: 'uncertain',
      message: 'A nested remote command could not be confirmed stopped',
    });
}

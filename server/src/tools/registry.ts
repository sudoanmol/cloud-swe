import { ImageMediaType } from '@cloud-swe/protocol/attachments';
import { createRegistry, type ToolRegistration } from '@earendil-works/pi-durable';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from '@earendil-works/pi-durable/tools';

import { backgroundTools } from '../commands/background-tools.ts';
import { hasUnresolvedCommands } from '../commands/interrupt.ts';
import { environment } from '../commands/pi-environment.ts';
import { unresolvedReason } from '../commands/records.ts';
import { executeCommand } from '../commands/run.ts';
import { type ToolHost, toolWorkspace } from '../core/tool-host.ts';
import { secretRequestTool } from '../environments/secret-requests.ts';
import { environmentTool } from '../environments/variable-tool.ts';
import { repoTools } from '../git/tools.ts';
import { imageHooks, type ImageStore } from '../images/capture.ts';
import { promptSections, toolDescriptions } from '../prompts/index.ts';
import type { SessionTrace } from '../telemetry.ts';
import { questionTool } from './questions.ts';
import { scriptTool } from './scripts.ts';
import { todoTool } from './todo.ts';
import { traceHooks } from './trace-hooks.ts';
import { webTools } from './web/web-tools.ts';

/**
 * `read` passes an image through as it is, whatever its size: nothing is resized on our side. Its result is stored as
 * an attachment, and a model request carries a note in place of one the model would refuse (images/image-refs.ts).
 * Another type, such as BMP, is refused.
 */
const unchangedImages: ImageProcessor = {
  prepare: async (bytes, mimeType) =>
    ImageMediaType.safeParse(mimeType).success ? { data: Buffer.from(bytes).toString('base64'), mimeType } : undefined,
};

export function toolRegistry(host: ToolHost, images: ImageStore, trace: SessionTrace) {
  const registry = createRegistry();

  registry.install({
    name: 'cloud-swe',
    sections: promptSections(host.store),
  });
  const bash = createBashTool();

  const read: ToolRegistration = {
    ...createReadTool({ images: unchangedImages }),
    description: toolDescriptions.read,
    // It changes nothing, so one that a restart cut short, or that still waited for its sandbox, runs again.
    replay: 'safe',
  };

  const write = { ...createWriteTool(), description: toolDescriptions.write };
  const edit = { ...createEditTool(), description: toolDescriptions.edit };

  const wrappedBash: typeof bash = {
    ...bash,
    description: toolDescriptions.bash,
    // Only the application wrapper replays: it reattaches to the saved UUID job, not to the shell command.
    replay: 'safe',
    async execute(args, api, context) {
      const sandbox = await toolWorkspace(host, context.abortSignal);

      const env = environment(host, await sandbox.root(), (command, options, ctx) =>
        executeCommand(host, sandbox, api, command, options, ctx),
      );

      return bash.execute(args, { ...api, env }, context);
    },
  };

  const assertCommandsResolved = (original: ToolRegistration): ToolRegistration => ({
    ...original,
    async execute(args, api, context) {
      if (await hasUnresolvedCommands(host)) throw new Error(unresolvedReason);

      return original.execute(args, api, context);
    },
  });

  registry.install({
    name: 'coding-tools',
    tools: [read, assertCommandsResolved(write), assertCommandsResolved(edit), wrappedBash, ...backgroundTools(host)],
  });

  const firecrawlKey = host.env.FIRECRAWL_API_KEY?.trim();

  if (firecrawlKey) registry.install({ name: 'web-tools', tools: webTools(host, firecrawlKey) });

  // There is no git_push: agents push with git, and the GitHub token is added outside the sandbox (environments/sync.ts).
  registry.install({ name: 'git', tools: repoTools(host) });
  registry.install({ name: 'interaction', tools: [todoTool, questionTool(host.store)] });
  registry.install({ name: 'environment', tools: [environmentTool(host.store), secretRequestTool(host.store)] });

  if (host.env.EVAL_CODEMODE) registry.install(scriptTool(host, images));

  // No base64 image reaches Pi's storage: each is stored as an attachment first.
  registry.install(imageHooks(images));

  // After the images, so a trace names each instead of holding it.
  if (trace.on) registry.install(traceHooks(trace));

  return registry;
}

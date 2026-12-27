import { type Extension, GenerationTask, hook, ToolTask } from '@earendil-works/pi-durable';

import type { SessionTrace } from '../telemetry.ts';

/** Traces the runs and tool calls of a chat, nested calls included. */
export const traceHooks = (trace: SessionTrace): Extension => ({
  name: 'traces',
  hooks: [
    hook(GenerationTask, {
      // A message starts its run's trace itself (sessions/controller.ts). This is for the runs none does: one that goes
      // on after a restart, and a message that waited for the run before it.
      async beforeRequest({ messages }, api, context) {
        const asked = messages.findLast(({ role }) => role === 'user');
        trace.beginRun((await api.agent(context)).model, asked?.content);

        return undefined;
      },
      onRunEnd: (end) => trace.endRun(end.reason),
    }),
    hook(ToolTask, {
      beforeTool(call, api) {
        trace.toolStarted(Number(api.taskId), call.name, call.arguments, call.parent && Number(call.parent.taskId));

        return undefined;
      },
      afterTool(_call, result, api) {
        const failed = result.isError === true;
        const output = result.output ?? result.structuredOutput;
        // Why a call failed is only in its diagnostics.
        trace.toolEnded(Number(api.taskId), failed ? [output, result.diagnostics] : output, failed);

        return undefined;
      },
    }),
  ],
});

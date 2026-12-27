import assert from 'node:assert/strict';

import { McpServerConfig } from '@cloud-swe/protocol/mcp';
import type { z } from 'zod';

import { readEnv } from '../../src/env.ts';
import type { ToolResult } from '../../src/harness/entries.ts';
import { runCall } from '../../src/harness/tools.ts';
import { Mcp } from '../../src/mcp/index.ts';
import { pairedTools } from '../../src/tools/pair.ts';
import { memoryDb, storedSession } from './fakes.ts';
import { call, type Call } from './rig.ts';
import { settings } from './server.ts';

/** What the model reads of a result. */
export const said = ({ content, diagnostics }: ToolResult) =>
  [
    ...content.map((block) => (block.type === 'text' ? block.text : `[${block.mimeType}]`)),
    ...diagnostics.map(({ message }) => message),
  ].join('\n');

/** The gateway and its two tools as a chat has them, with no server and no sandbox around them. */
export function mcpRig(overrides: Record<string, string> = {}) {
  const db = memoryDb();
  const mcp = new Mcp(db, readEnv({ ...settings, DATA_DIR: '/unused', ...overrides }));
  const store = storedSession(undefined, db);

  const run = (asked: Call, signal = new AbortController().signal, chat = store) =>
    runCall(
      pairedTools({ mcp, store: chat }, []).find(({ name }) => name === asked.name),
      { type: 'toolCall', ...asked },
      {
        ref: { entryId: 1, callId: asked.id },
        conversationId: 1,
        runId: '',
        operationId: '',
        signal,
        progress: () => {},
      },
    );

  return {
    db,
    mcp,
    store,
    run,
    put(name: string, config: z.input<typeof McpServerConfig>) {
      const put = mcp.put(name, McpServerConfig.parse(config));
      assert.ok(put.ok);
    },
    test: async (name: string) => {
      const tested = await mcp.test(name);
      assert.ok(tested.ok);

      return tested.value;
    },
    search: async (args: Call['arguments']) => said(await run(call('tool_search', args))),
    /** Calls a tool of an MCP server. */
    use: (server: string, tool: string, args: Call['arguments'] = {}, signal?: AbortSignal) =>
      run(call('tool_call', { server, tool, arguments: args }), signal),
    async [Symbol.asyncDispose]() {
      await mcp.close();
      db.close();
    },
  };
}

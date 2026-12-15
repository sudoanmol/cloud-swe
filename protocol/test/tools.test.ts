/**
 * Path: protocol/test/tools.test.ts
 * Used by: pnpm test.
 * Purpose: Pi-to-protocol native content projection, redaction stripping, malformed-block tolerance and image-byte exclusion.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ATTACHMENT_LIMITS } from '../src/attachments.ts';
import { NativeContent, NativeLive, NativeToolResult, NativeUserMessage } from '../src/native.ts';

const operationId = 'fa879d6e-bd71-48df-a621-f070c8df45db';

test('tool arguments and parent identity are native values, including calls inside assistant content', () => {
  const content = NativeContent.parse([
    { type: 'text', text: 'Working' },
    { type: 'toolCall', id: 'call-A', name: 'codemode', arguments: { code: 'return 1' } },
  ]);

  assert.deepEqual(content[1], {
    kind: 'tool_call',
    toolCallId: 'call-A',
    name: 'codemode',
    arguments: { code: 'return 1' },
  });
});

test('redacted reasoning projects as a thought with no text, in committed and live content alike', () => {
  const content = NativeContent.parse([
    { type: 'thinking', thinking: '[Reasoning redacted]', redacted: true },
    { type: 'thinking', thinking: 'Check the proxy first.[Reasoning redacted]' },
    { type: 'thinking', thinking: '  Keep  this  as written.  ' },
  ]);

  assert.deepEqual(content, [
    { kind: 'reasoning', text: '' },
    { kind: 'reasoning', text: 'Check the proxy first.' },
    { kind: 'reasoning', text: '  Keep  this  as written.  ' },
  ]);

  const live = NativeLive.parse({
    generation: {
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '[Reasoning redacted]' }], timestamp: 1 },
    },
  });

  assert.deepEqual(live.generation?.message?.content, [{ kind: 'reasoning', text: '' }]);
});

test('a tool name over the protocol cap projects as unrecognized instead of throwing', () => {
  const name = 'x'.repeat(300);

  const content = NativeContent.safeParse([
    { type: 'text', text: 'hi' },
    { type: 'toolCall', id: 'call-A', name, arguments: {} },
  ]);

  assert.deepEqual(content.data, [{ kind: 'text', text: 'hi' }]);

  const result = NativeToolResult.safeParse({
    role: 'toolResult',
    toolCallId: 'call-A',
    toolName: name,
    content: 'nope',
    isError: true,
    timestamp: 1,
  });

  assert.equal(result.success, false);
});

test('content the server does not recognise is dropped, never a parse failure', () => {
  const blocks = [null, 42, 'loose', { text: 'no type' }, { type: 'mystery' }, { type: 'text', text: 5 }];

  assert.deepEqual(NativeContent.parse([...blocks, { type: 'text', text: 'kept' }]), [{ kind: 'text', text: 'kept' }]);

  for (const content of [null, undefined, 7, { type: 'text', text: 'not in an array' }]) {
    assert.deepEqual(NativeContent.parse(content), []);
  }
});

test("Pi's image content projects only through the attachments its entry names, never as its bytes", () => {
  const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };

  assert.deepEqual(NativeContent.parse([{ type: 'text', text: 'look' }, image]), [{ kind: 'text', text: 'look' }]);

  const attachment = { id: operationId, mediaType: 'image/png' };
  assert.deepEqual(NativeUserMessage.parse({ attachments: [attachment] }), { attachments: [attachment] });
  assert.deepEqual(NativeUserMessage.parse({ operationId }), { operationId, attachments: [] });
  assert.equal(
    NativeUserMessage.safeParse({ attachments: Array(ATTACHMENT_LIMITS.perMessage + 1).fill(attachment) }).success,
    false,
  );
  assert.equal(
    NativeUserMessage.safeParse({ attachments: [{ ...attachment, mediaType: 'text/plain' }] }).success,
    false,
  );
});

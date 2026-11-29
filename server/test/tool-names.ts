/**
 * Path: server/test/tool-names.ts
 * Used by: server/test/messages.test.ts.
 * Purpose: Every tool a session's primary thread offers, in registration order.
 */

export const TOOL_NAMES = [
  'read',
  'write',
  'edit',
  'bash',
  'bash_background',
  'bash_output',
  'bash_stop',
  'git_clone',
  'git_set_base_repo',
  'todo',
  'ask_user_question',
  'set_environment_variable',
  'request_network_secret',
  'subagent',
  'codemode',
];

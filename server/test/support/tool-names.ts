/** The tools in each request of a chat, which hold the start of its cache. */
export const LISTED_TOOLS = [
  'read',
  'write',
  'edit',
  'bash',
  'git_clone',
  'skill',
  'ask_user_question',
  'show_html',
  'delegate_task',
  'tool_search',
  'tool_call',
];

/** Those the agent finds with `tool_search` and runs with `tool_call`. */
export const RARE_TOOLS = [
  'bash_output',
  'bash_stop',
  'thread_list',
  'thread_read',
  'thread_send',
  'task_status',
  'task_cancel',
  'model_list',
  'set_environment_variable',
  'request_network_secret',
  'git_set_base_repo',
];

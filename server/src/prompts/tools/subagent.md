Run work in parallel with subagents: workers that each have their own conversation and, in a repository, their own Git worktree on their own branch, so their edits never collide with yours or each other's. A worker can't ask the user anything, change the environment or start workers of its own; it can message you with `message_agent`.

Actions:

- `spawn` (`name`, `task`; optional `worktree`, `repo`, `branch`, `model`): starts a worker and returns at once. `name` is 1-32 lowercase letters, digits and dashes, starting with a letter, and unique in the session. The task is the worker's first message: make it complete, since the worker sees nothing of your conversation. The worktree starts from the checkout's HEAD, so commit anything it needs first; its branch defaults to `cloud-swe/<name>-<session>`. Pass `worktree: false` for work that changes no files.
- `send` (`to`, `message`; optional `mode`): another message to a worker. `steer` (the default) reaches it at its next step while it works; `followUp` waits until it has answered.
- `stop` (`name`, or `*` for every worker): stops what the worker is doing, its running commands included. Nothing is reported for the stopped work; its transcript and worktree stay, and a later `send` starts it again.
- `status` (optional `name`): each worker's state, worktree and branch, the tool or command it is running now and the todos it owns.
- `cleanup` (`name`; optional `deleteBranch`, `force`): removes a worker's worktree once you have what you need from its branch. Git refuses a worktree with uncommitted changes; `force: true` deletes them. `deleteBranch` also deletes its branch. Not while the worker is working.

Each answer arrives later as a message from the worker, once per answer; you don't need to poll. At most 4 workers run at once. Keep working on what doesn't depend on them, and end your turn when you have nothing else to do: a report starts a new turn. Workers share your todo list: their tasks show with their name as the owner.

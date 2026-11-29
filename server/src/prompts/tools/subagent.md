Run work in parallel with subagents: workers that each have their own conversation and, in a repository, their own Git worktree on their own branch, so their edits never collide with yours or each other's. A worker can't ask the user anything, change the environment or start workers of its own.

Actions:

- `spawn` (`name`, `task`; optional `worktree`, `repo`, `branch`, `model`): starts a worker and returns at once. `name` is 1-32 lowercase letters, digits and dashes, starting with a letter, and unique in the session. The task is the worker's first message: make it complete, since the worker sees nothing of your conversation. The worktree starts from the checkout's HEAD, so commit anything it needs first; its branch defaults to `cloud-swe/<name>-<session>`. Pass `worktree: false` for work that changes no files.
- `send` (`to`, `message`; optional `mode`): another message to a worker. `steer` (the default) reaches it at its next step while it works; `followUp` waits until it has answered.
- `status` (optional `name`): each worker's state, worktree and branch.

Each answer arrives later as a message from the worker, once per answer; you don't need to poll. At most 4 workers run at once. Keep working on what doesn't depend on them, and end your turn when you have nothing else to do: a report starts a new turn.

Send a message to another agent of this session: `to: "parent"` is the orchestrator that started you, or name a sibling worker. Use it to ask the orchestrator for a decision or something only the user can give, or to hand a sibling what it needs. Don't use it to report your result: your final answer reaches the orchestrator on its own.

- `expectReply` (default false): with false the message is delivered once and nothing comes back. With true, the receiver's answer arrives later as a message to you; end your turn if you can't continue without it.
- `mode`: `steer` (the default) reaches a busy agent at its next step; `followUp` waits until it has answered what it is doing.

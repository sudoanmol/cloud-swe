# Protocol rules

For `protocol/`, the contract between the server and its clients. [`README.md`](README.md) describes the contract itself. The root [`AGENTS.md`](../AGENTS.md) applies too, and says where a new rule goes.

- **Only what crosses the wire lives here.** What the server stores, or alone decides, is defined in the server beside the code that uses it.

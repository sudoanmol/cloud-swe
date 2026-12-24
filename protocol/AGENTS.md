# Protocol rules

For `protocol/`, the contract between the server and the app. [`README.md`](README.md) describes the contract itself. The root [`AGENTS.md`](../AGENTS.md) applies too, and says where a new rule goes.

- **Protocol samples:** a new or changed response, event or union variant gets its sample in `protocol/fixtures/` (`bun run --cwd protocol fixtures`), which the iOS client decodes. One the app has no use for goes in `fixtures/without-app/`.
- **Only what crosses the wire lives here.** What the server stores, or alone decides, is defined in the server beside the code that uses it.

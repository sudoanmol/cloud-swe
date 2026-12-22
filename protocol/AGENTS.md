# Protocol rules

For `protocol/`, the contract between the server and the app. [`README.md`](README.md) describes the contract itself. The root [`AGENTS.md`](../AGENTS.md) applies too, and says where a new rule goes.

- **Protocol samples:** a new or changed response, event or union variant gets its sample in `protocol/fixtures/` (`bun run --cwd protocol fixtures`), which the iOS client decodes.
- **Stored records:** schemas live in `protocol/src/storage.ts`. Update them in place; do not add read-time upgrades or version fields while backward compatibility is off.

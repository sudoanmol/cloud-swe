# Protocol

The Zod schemas in `src/` define every request, response, event and stored record, and the doc comments on them say what each route does. This file holds the rules a client must follow that a schema can't express.

## Requests and retries

- Authenticate before any session lookup. An ID the caller can't access is 404, never 403. No credential goes in a URL or an SSE payload.
- The client picks an operation UUID before sending and reuses it on every retry. The same ID with the same intent returns the original result; a different intent is 409 `operation_conflict`.
- A create retry repeats the first body exactly: adding or dropping an optional field that has a default makes it a different body.
- A timeout is not a rejection: retry with the same operation ID. Never resend the same text under a new ID, or both messages run.
- `cancelling` is not `cancelled`. Put `restoredMessages` back in the editor. A cancel targets only its bound task, never the whole conversation.
- `checkedAt` is when the server last read a background command: `running` with an old `checkedAt` is unknown, not live. `unreachable` is never `stopped` or `idle`.
- Read the sandbox (files, changes) only when the person opens a view or refreshes, never on a timer: each read wakes the sandbox and keeps it billed. A null patch in a truncated `Changes` answer means left out, not empty.
- Show a secret request's hosts plainly and let the person edit them: an injected agent may ask for a key with a hostile host.
- Rewind forks: the old conversation stays readable but takes no messages, and files and Git are not reverted.

## Tolerance and fixtures

An older client must read a newer server, so every enum and tagged union in a response is open: a client keeps an unknown enum value as its raw string and decodes an unknown variant as unknown. Response fields are only added. Request enums are closed. `fixtures/` holds one JSON sample per response, event kind and union variant, which the Swift client's tests decode; the tests in `test/` fail when a sample is missing or stale, and `pnpm --filter @cloud-swe/protocol fixtures` rewrites them.

## The event stream

The rules `server/test/event-stream.ts` applies, where applying every event to the first snapshot must give exactly what `GET .../snapshot` returns.

1. Keep the session, the conversation's committed entries in order, `history.nextCursor`, the live layer, and `lastId`: the last SSE `id:` received (empty means none).
2. After applying an event that has an `id:` line, set `lastId` to it. An event without one leaves it unchanged.
3. `snapshot`: replace the session, the committed tail, `nextCursor` and the live layer. Keep older pages fetched from history, by entry ID. It can come at any time, not only first.
4. `session`: replace the session. One arrives at least every 15 seconds; after about 30 seconds without any event, treat the connection as dead and reconnect.
5. `entries`: first check that `after` equals `lastId` (null equals empty). If it does not, entries were missed: close and reconnect with `lastId`. Otherwise replace each entry whose ID is already held, and append the rest. An old ID can come again: a tool entry whose outcome changed.
6. A committed tool entry with outcome `uncertain` is provisional. A client holding one when it reconnects does so without a cursor and takes the snapshot, because the server cannot tell whether it resolved meanwhile.
7. `live`: replace the live layer whole.
8. Reconnect with `Last-Event-ID: <lastId>`, or `?after=<lastId>` when opening fresh from a cached transcript. Expect either a `snapshot`, or `session`, then `entries` if any, then `live`.
9. Older pages: page `history` from the snapshot's `nextCursor`. It stays right as entries are appended, because it points before the first held entry.
10. After applying a `session` or `snapshot` event, compare `session.activeConversationId` with the stream's conversation. If they differ, the session was rewound: its `run`, `pending` and `todos` now describe the new conversation. Close the stream and open the active conversation's, either without a cursor (a `snapshot` follows) or with `?after=<the newest held entry above the cut>` after dropping the held entries from the cut on, which continues without a snapshot.

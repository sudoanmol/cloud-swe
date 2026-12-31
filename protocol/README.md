# The contract with clients

The schemas in `src/` are the contract, and the server checks every answer against them. This file holds what a schema can't say. The routes start in `server/src/app.ts`, and each error's status and text are in `server/src/lib/errors.ts`.

Every route except sign-in needs `Authorization: Bearer <token>`. JSON bodies are strict and at most 128 KiB.

## Admission and recovery rules

- **Make an operation ID before sending, and repeat it on every retry.** The same ID with the same body returns the first result. The same ID with another body is 409 `operation_conflict`. A creation retry must repeat the body as first sent, also where it left something out.
- **No answer is not a refusal.** Send the same request again. Never send the same text under a new ID, because both would run.
- **A receipt means the message was accepted, not that the agent is done.** While it can't be confirmed, the answer is 503, never an invented success.
- **`mode`:** `reject` (the default) refuses while a run is going. `steer` joins the run at its next step. `followUp` waits for its end, one at a time. On an idle chat all three start a run. At most 100 can wait, and `Session.pending` lists them.
- **`sent` on a user's message** has the operation ID it was admitted with, the same as in `Session.pending`, so match a waiting bubble by ID, never by text. `steered` is true only when the run that was going read it after a tool call.
- **A cancel names one message.** One that waits is withdrawn alone. One that runs takes the waiting ones with it. Their texts come back in `restoredMessages`, for the composer. `cancelling` is not `cancelled` yet. A `waiting` run has ended and can still be cancelled, which stops what the chat waits for.
- **Rewind** removes an entry and everything after it, on an idle chat only (409 `session_not_idle`). The chat goes on in a new conversation, `activeConversationId`; the old one can be read but takes nothing. Editing a message is a rewind before it, then a message. Files are never put back.
- **Archiving** needs a chat that doesn't work (409 `session_not_idle`): cancel the run first, also one that is `waiting` or that failed with a `for`. So a client offers it only when `run` is none of these: `running`, `retrying`, `cancelling`, `waiting`, `failed` with a `for`, and `pending` is empty. Messages behind a failed run are cancelled one by one.
- **An answer to a question or a secret request counts once.** The first wins and a repeat returns it. The server delivers it by itself, also after a restart.

## What a value means

- **`title`** is the first message's first line until a model writes a better one, a few seconds later. A rename always wins.
- **`run.kind` `waiting`** means that the run ended and the next starts by itself. `for` says after what: `subagents` that owe a report, or a `command` that wakes the agent when it ends, and every 30 minutes until then. The chat takes messages like an idle one.
- **`from` on a user's message,** also in `Session.pending`, says who it is from: the `person`, or something that reached the agent by itself. That is the person's answer to a `question` or a `secret_request`, a `task` or a `message` of another session's agent, the `report` of a subagent, or a `command` that ended or still runs. Each carries what it is about as it was then, with its ID, so nothing has to be read out of the text or looked up. The text is what was said, and is empty for a report without a last message and a command without output. The agent reads more around it, which no client gets.
- **`updatedAt`** is the time of the newest message, or of the last rewind.
- **`workspace.id`** is not one chat's alone: a subagent works in its parent's sandbox, unless it was given one of its own, and its files are then its parent's files.
- **`workspace.state`** comes from the provider and can be 15 seconds old. `unreachable` doesn't mean stopped. `starting` ends by itself, and so does `waiting`: the sandbox can't start yet, and a run waits in line for it. `workspace.wait` says for what: `memory` on our own sandbox server, 10 minutes at most, or a `machine`, more `starts` or room under its `limit` at Boat, 23 hours at most, or any `answer`. A cancel ends the wait, and a restart of the server begins `since` anew.
- **`sandbox_no_memory`, `sandbox_no_machine`, `sandbox_no_starts` and `sandbox_too_many`** (503) answer what doesn't wait in line: files, changes and a message to a chat whose sandbox was deleted. Nothing was started, so the same request can be sent again. Files and changes get `sandbox_no_starts` before the starts run out, because the last ones are kept for messages.
- **`backgroundCommands[].checkedAt`** says when the server last looked. After a run nothing looks, unless the chat is `waiting` for a `command`, so one can read `running` with an old time. Reading its output looks, and keeps a running sandbox awake. A stop for a sleeping sandbox answers `running` with `stopping: true` and happens when it wakes.
- **Files and changes** wake a sleeping sandbox and keep it awake for some minutes after each read. Read when the person opens or refreshes a view, never on a timer. No run starts. When `truncated`, the totals count only what was read, and a null patch means left out, not empty.
- **A network secret's value** never comes back, nor its placeholder. Environment changes don't come over the stream: read `GET /v1/environments` again.
- **An MCP server** is replaced whole by a `PUT`, key and sign-in included. Its key, path and arguments never come back. `POST /v1/mcp/servers/:name/test` connects to it, and may take 20 seconds. The answer `sign_in` holds a page to open in a browser, good for 10 minutes; test again afterwards.
- **Signing in with ChatGPT** is up to the client. `POST /v1/credentials/models/chatgpt/sign-in` answers with a page to open and the `redirectUrl` that OpenAI sends the browser to afterwards, on the device that the browser runs on. The client answers that address itself, or has the person copy it from the browser, where nothing loads. It sends the whole address, with all that OpenAI added, to `POST …/sign-in/finish`, within 10 minutes. After any failure it starts again. `DELETE /v1/credentials/models/chatgpt` signs out, and a `PUT` is refused, because there is no key.
- **Images** are two uploads under one ID: the copy the model sees, which a message needs, and optionally the original. The app makes both; the server never resizes. The newest 20 that no message names are kept.
- **`GET /v1/models`** lists the current models that the account has at each provider, as the provider says itself: the newest of each kind. It can take 5 seconds, and it changes with a key, so show the last answer and ask again when the person opens the picker. A model that is no longer listed still runs, so keep a choice of one.
- **A model change** counts from the next model request, also during a run. Leaving `effort` out keeps it, or takes the nearest the new model has.
- **A tool entry with outcome `uncertain`** may still change.

## The stream

`snapshot` replaces everything, `session` the session, `entries` adds or replaces finished entries, and `live` replaces what is being written now, at most every 100 ms. In one step they come as `entries`, `live`, `session`, so a run never looks ended before its last entry. A streaming message becomes an entry with the same `createdAt`. A compaction adds a `compaction` entry and removes nothing. A `notice` entry is context for the model and shows nothing.

## What a client does with the stream

The same rules the server tests apply in `server/test/support/event-stream.ts`, where applying every event to the first snapshot must give exactly the snapshot that a new connection gets.

1. Keep the session, the conversation's committed entries in order, `history.nextCursor`, the live layer, and `lastId`: the last SSE `id:` received (empty means none).
2. After applying an event that has an `id:` line (`snapshot` and `entries`), set `lastId` to it. An event without one leaves it unchanged.
3. `snapshot`: replace the session, the committed tail, `nextCursor` and the live layer. Keep older pages fetched from history, by entry ID. It can come at any time, not only first.
4. `session`: replace the session. One arrives at least every 15 seconds; after about 30 seconds without any event, treat the connection as dead and reconnect.
5. `entries`: first check that `after` equals `lastId` (null equals empty). If it does not, entries were missed: close and reconnect with `lastId`. Otherwise replace each entry whose ID is already held, and append the rest. An old ID can come again: a tool entry whose outcome changed.
6. A committed tool entry with outcome `uncertain` is provisional. A client holding one when it reconnects does so without a cursor and takes the snapshot, because the server cannot tell whether it resolved meanwhile.
7. `live`: replace the live layer whole.
8. Reconnect with `Last-Event-ID: <lastId>`, or `?after=<lastId>` when opening fresh from a cached transcript. Expect `session`, then `entries` if any, then `live`; or a `snapshot`, when that entry is unknown to this conversation or more than 100 entries behind the newest.
9. Older pages: page `history` from the snapshot's `nextCursor`. It stays right as entries are appended, because it points before the first held entry.
10. After applying a `session` or `snapshot` event, compare `session.activeConversationId` with the stream's conversation. If they differ, the session was rewound: its `run` and `pending` now describe the new conversation. Close the stream and open the active conversation's, either without a cursor (a `snapshot` follows) or with `?after=<the newest held entry above the cut>` after dropping the held entries from the cut on, which continues without a snapshot.

## Tolerance and samples

An older app must read a newer server. Response fields and variants are only added: keep an unknown enum value as its raw string, and decode an unknown variant as unknown. Request enums are closed.

`fixtures/` holds one JSON sample per response, event and variant, which the Swift tests decode. Those of routes the app doesn't use are in `fixtures/without-app/`, which they leave out. `test/fixtures.test.ts` fails when a sample is missing or differs, and `bun run --cwd protocol fixtures` rewrites them.

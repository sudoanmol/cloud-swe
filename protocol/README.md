# The contract with clients

The schemas in `src/` are the contract, and the server checks every answer against them. This file holds what a schema can't say. The routes start in `server/src/app.ts`, and each error's status and text are in `server/src/lib/errors.ts`.

Every route except sign-in, and the socket, needs a session: a script sends `Authorization: Bearer <token>`, and a browser the cookie it got at `/v1/auth/login`, from where it comes back to `/?sign-in=<outcome>` (`SignInOutcome`). With the cookie, a request that isn't a `GET`, and the socket, must come from the server's own page (`Origin`), or the answer is 401. JSON bodies are strict and at most 128 KiB.

## Admission and recovery rules

- **Make an operation ID before sending, and repeat it on every retry.** The same ID with the same body returns the first result. The same ID with another body is 409 `operation_conflict`. A creation retry must repeat the body as first sent, also where it left something out.
- **No answer is not a refusal.** Send the same request again. Never send the same text under a new ID, because both would run.
- **A receipt means the message was accepted, not that the agent is done.** While it can't be confirmed, the answer is 503, never an invented success.
- **`mode`:** `reject` (the default) refuses while a run is going. `steer` joins the run at its next step. `followUp` waits for its end, one at a time. On an idle chat all three start a run. At most 100 can wait, and `Session.pending` lists them.
- **`sent` on a user's message** has the operation ID it was admitted with, the same as in `Session.pending`, so match a waiting bubble by ID, never by text. `steered` is true only when the run that was going read it after a tool call.
- **A cancel names one message.** One that waits is withdrawn alone. One that runs takes the waiting ones with it. Their texts come back in `restoredMessages`, for the composer. `cancelling` is not `cancelled` yet. A `waiting` run has ended and can still be cancelled, which stops what the chat waits for.
- **Rewind** removes an entry and everything after it, on an idle chat only (409 `session_not_idle`). The chat goes on in a new conversation, `activeConversationId`; the old one can be read but takes nothing. Editing a message is a rewind before it, then a message. Files are never put back.
- **Settling** a chat, which puts it away, needs a chat that doesn't work (409 `session_not_idle`): cancel the run first, also one that is `waiting` or that failed with a `for`. So a client offers it only when `run` is none of these: `running`, `retrying`, `cancelling`, `waiting`, `failed` with a `for`, and `pending` is empty. Messages behind a failed run are cancelled one by one.
- **Deleting** a chat (`DELETE /v1/sessions/:sessionId`, 204) takes its subagents along, for good. It is refused like settling, also while one of them works. Nothing else ever deletes a chat.
- **An answer to a question or a secret request counts once.** The first wins and a repeat returns it. The server delivers it by itself, also after a restart.

## What a value means

- **`title`** is the first message's first line until a model writes a better one, a few seconds later. A rename always wins.
- **`run.kind` `waiting`** means that the run ended and the next starts by itself. `for` says after what: `subagents` that owe a report, or a `command` that wakes the agent when it ends, and every 30 minutes until then. The chat takes messages like an idle one.
- **`from` on a user's message,** also in `Session.pending`, says who it is from: the `person`, or something that reached the agent by itself. That is the person's answer to a `question` or a `secret_request`, a `task` or a `message` of another session's agent, the `report` of a subagent, or a `command` that ended or still runs. Each carries what it is about as it was then, with its ID, so nothing has to be read out of the text or looked up. The text is what was said, and is empty for a report without a last message and a command without output. The agent reads more around it, which no client gets.
- **`updatedAt`** is the time of the newest message, or of the last rewind.
- **`workspace.id`** is not one chat's alone: a subagent works in its parent's sandbox, unless it was given one of its own, and its files are then its parent's files.
- **`workspace.state`** comes from the provider and can be 15 seconds old. `unreachable` doesn't mean stopped. `starting` ends by itself, and so does `waiting`: the sandbox can't start yet, and a run waits in line for it. `workspace.wait` says for what: `memory` on our own sandbox server, 10 minutes at most, or a `machine`, more `starts` or room under its `limit` in the cloud, 23 hours at most, or any `answer`. A cancel ends the wait, and a restart of the server begins `since` anew.
- **`sandbox_no_memory`, `sandbox_no_machine`, `sandbox_no_starts` and `sandbox_too_many`** (503) answer what doesn't wait in line: files, changes and a message to a chat whose sandbox was deleted. Nothing was started, so the same request can be sent again. Files and changes get `sandbox_no_starts` before the starts run out, because the last ones are kept for messages.
- **`backgroundCommands[].checkedAt`** says when the server last looked. After a run nothing looks, unless the chat is `waiting` for a `command`, so one can read `running` with an old time. Reading its output looks, and keeps a running sandbox awake. A stop for a sleeping sandbox answers `running` with `stopping: true` and happens when it wakes.
- **Files and changes** wake a sleeping sandbox and keep it awake for some minutes after each read. Read when the person opens or refreshes a view, never on a timer. No run starts. When `truncated`, the totals count only what was read, and a null patch means left out, not empty.
- **A network secret's value** never comes back, nor its placeholder. Environment changes don't come over the socket: read `GET /v1/environments` again. Which one a session has is in the session, and a `PATCH` with `environment` changes it for its subagents too.
- **An MCP server** is replaced whole by a `PUT`, key and sign-in included. Its key, path and arguments never come back. `POST /v1/mcp/servers/:name/test` connects to it, and may take 20 seconds. The answer `sign_in` holds a page to open in a browser, good for 10 minutes; test again afterwards.
- **Signing in with ChatGPT** is up to the client. `POST /v1/credentials/models/chatgpt/sign-in` answers with a page to open and the `redirectUrl` that OpenAI sends the browser to afterwards, on the device that the browser runs on. The client answers that address itself, or has the person copy it from the browser, where nothing loads. It sends the whole address, with all that OpenAI added, to `POST …/sign-in/finish`, within 10 minutes. After any failure it starts again. `DELETE /v1/credentials/models/chatgpt` signs out, and a `PUT` is refused, because there is no key.
- **Files** of any kind are attached in two steps. Each is uploaded first, under an ID of the client's and with no chat named, so one can be on its way before its chat exists. A message then names up to 20 by ID, and needs no text. An upload that is repeated with the same ID, name and bytes finds the first one. Once a message is accepted its files are the chat's, and are served under the chat's address. One that no message names is dropped after 7 days, or sooner when all of them together pass 2 GB, and a message that names it is then refused with `attachment_not_found`. A message that comes back from a cancel gives its files back too, which are still the chat's and can be sent again in it.
- **What the model gets of a file:** an image is shown to it, in a copy the server makes when it is too large. Of every file it is told the name, the type, the size and where the file is in the sandbox.
- **A page an agent shows** is a call of `show_html` that succeeded: its title is in the arguments, and `details.pageId` names the page (`src/pages.ts`). Show it in a frame at its own address, never by putting its HTML into the client's page: only the answer's policy keeps it away from the app. It tells the frame's owner its height.
- **`GET /v1/models`** lists the current models that the account has at each provider, as the provider says itself: the newest of each kind. It can take 5 seconds, and it changes with a key, so show the last answer and ask again when the person opens the picker. A model that is no longer listed still runs, so keep a choice of one.
- **A model change** counts from the next model request, also during a run. Leaving `effort` out keeps it, or takes the nearest the new model has.
- **A tool entry with outcome `uncertain`** may still change.

## The live socket

`GET /v1/live` is a WebSocket, and the only thing the server sends by itself. A client keeps one open and follows topics over it, each under an ID of its own: `{"kind":"follow","id":1,"topic":{"kind":"sessions"}}`. It gets the topic's state at once, then every change, the same as every other client. The first change after a quiet time comes at once, and later ones at most every 100 ms. Whatever a client does goes over the other routes, never over the socket.

| Topic          | Holds                                                                              |
| -------------- | ---------------------------------------------------------------------------------- |
| `sessions`     | The main list: its first page, then the rows that changed and the sessions deleted |
| `conversation` | One conversation: its session, newest entries, and what is being written and run   |

Everything else is read when it is shown: environments, MCP servers, sign-ins, files, changes, search, the settled chats and older pages.

## What a client does with it

`src/apply.ts` has the rules as functions, which the web app and the server's tests use. Following from the first snapshot must always give what a new client gets.

1. **`pong`** answers `ping`. After about 30 seconds without a frame, ping included, the connection is dead: open another. Do so at once when the device wakes or gets its network back.
2. **After a new connection,** follow everything again. `sessions` begins with a snapshot that replaces the rows, later pages too. For `conversation`, send `after`, the newest entry held (`resumeAfter`): what is missing follows, or a snapshot when that entry is unknown to this conversation or more than 100 entries behind.
3. **`sessions`:** a `changes` row replaces the one with its ID and is put in order. One with `settledAt` leaves the list. One below the end of the last page that was loaded isn't shown yet.
4. **`conversation`:** apply the `events` of a frame together. `snapshot` replaces everything but the older pages that join on to it, and can come at any time. `entries` replaces entries whose ID is held and appends the rest. `live` and `session` replace theirs whole.
5. **`entries.after`** must be the newest entry held, or null for none. If not, entries were missed: follow the conversation again.
6. **An old entry can come again,** when a tool entry's outcome changed. One whose outcome is `uncertain` may still change, so a client that holds one when it comes back sends no `after`.
7. **A streaming message** becomes an entry with the same `createdAt`. A `compaction` entry removes nothing. A `notice` entry is context for the model and shows nothing.
8. **Older pages:** page `history` from the snapshot's `nextCursor`. It stays right as entries are appended.
9. **When `session.activeConversationId` is no longer the conversation followed,** the session was rewound, and its `run` and `pending` describe the new conversation. Follow that one, either without `after`, or after dropping the held entries from the cut on, which then needs no snapshot.
10. **`ended`** says that a topic can't be followed any longer, and why. After `internal_error`, wait and follow it again.
11. **A close with 4401** means that nobody is signed in: sign in before connecting again. 4400 means that the client sent what isn't a request. After any other, connect again, each time a little later.

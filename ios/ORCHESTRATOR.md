# Build the Cloud SWE iPhone app

You are the orchestrator. Build the whole iOS client in `ios/`, matching the approved design screen for screen, by
running subagents in parallel. This document is everything you need to start. Checked against `main` on
2026-12-03.

## The goal

A native SwiftUI iPhone app that signs in, lists chats, starts one, follows a running agent live, answers its
questions and secret requests, and shows its changes and files. Every screen on the design board exists in the app,
in light and dark, and looks the same as the board when the two are put side by side.

Done means: the app builds with no warnings you introduced, its tests pass, every screen in the table below has a
Simulator screenshot in both themes that matches its board image, and one real chat has been driven end to end
against a real server.

## What is true today

- `ios/` holds a blank app: `CloudSWE.xcodeproj`, one target, `CloudSWEApp.swift` and `FrameWatch.swift`. The
  `CloudSWE/` folder is a synced folder, so a new `.swift` file joins the target with no project edit. That is what
  makes parallel work safe: nobody touches the project file.
- The server is built and deployed. Its contract is `protocol/README.md` (routes, rules, and "What a client does
  with the stream"). `protocol/fixtures/` holds one JSON sample per response, event and union variant.
- Everything the design shows is on `main` and deployed: thinking effort on the model, the sandbox file and
  changes routes, chat search and the repository on a chat-list row (pull request #32, merged 2026-12-03). See
  "Newer server parts" below.
- No client exists yet, so the server keeps no backward compatibility (`AGENTS.md`). The protocol can still
  change under you: read `protocol/` at your branch's base, not from memory or this file.

## Read first

| What                                | Where                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Repo rules                          | `AGENTS.md` (commit rules, boundaries, lessons). It wins over this file where they differ                            |
| The API contract                    | `protocol/README.md`, `protocol/src/*.ts`, `protocol/fixtures/`                                                      |
| Server behaviour                    | `server/README.md`                                                                                                   |
| The design                          | Paper, file "Cloud SWE iOS — Polish", page "V2 — Fusion". Start with the artboard "00 Read me — V2 decisions"        |
| How to write the Swift              | Skills in `.agents/skills/`: `write-swift`, `liquid-glass-design`, `apple-design`, `ios-app-patterns`                |
| How to build, run and drive the app | "Commands" below for the Simulator; `ios/scripts/wd.ts` and the Appium line in `AGENTS.md` Lessons for a real iPhone |

## Rules for every agent

1. **The board is the spec.** Match layout, spacing, type sizes, colours, copy and icons. Where the board and this
   file disagree, the board wins. Where the board and the protocol disagree (a field the server doesn't send),
   stop and report it; never invent data.
2. **Use the system's pieces.** `NavigationStack`, `TabView`, sheets with detents, `Menu`, context menus, swipe
   actions, `.searchable`. Liquid Glass comes with them. Custom glass only on controls that float over content.
   When the drawn look fights the system control, take the system's and note it.
3. **Two themes from one set of tokens.** Catppuccin Latte (light) and Mocha (dark), following the system setting.
   No colour literal outside `DesignSystem/`.
4. **Fonts:** Allo for all text and OpenMono for code, through `DSType` only (no `.font(.system…)` except an SF
   Symbol's size). Mono is only for code: commands and their output, file names and paths, branches, commit SHAs,
   environment-variable and secret names, and repository slugs. Everything else is Allo, settings values, labels,
   statuses, timers and counts included; a number that must not jitter is Allo with `.monospacedDigit()`. The owner
   set this on 12 Dec ("Mono should only be for code related things as well as file names"), and it overrides the
   board's fonts. Text uses Dynamic Type styles, so sizes scale.
5. **Swift 6, main-actor by default, `@Observable` models, no third-party packages** unless you name what the
   system lacks. Check any iOS 26 or 27 API against the Xcode MCP's `DocumentationSearch` before using it.
6. **Stay in your folder.** Each worker owns the folders its task names and edits nothing else. Need a change in
   shared code? Report it; the orchestrator makes it.
7. **Never send a request twice under a new ID.** Every mutation carries an operation ID made once and reused on
   retry. A request with no answer is retried with the same ID, never dropped. Read "Admission and recovery
   rules" in `protocol/README.md`.
8. **No secrets in code, logs or screenshots.** The token lives in the Keychain. A secret's value is never shown
   again after it is saved.
9. **Tolerant decoding.** Every enum and tagged union in a response is open: keep an unknown enum value as its raw
   string and decode an unknown variant as `.unknown`.
10. Commit atomically with the `commit` skill. Don't run `pnpm test --e2b` or anything else that is billed.

## The screens

Artboard names are exact; each has a "— Latte" and a "— Mocha" twin.

| Screen                                                                | Feature folder | Server calls                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 01 Sign in                                                            | `Auth`         | `GET /v1/auth/login` (PKCE, in `ASWebAuthenticationSession`), `POST /v1/auth/exchange`                                                                                                                                         |
| 02 API key                                                            | `Auth`         | `GET`, `PUT`, `DELETE /v1/credentials/models/anthropic`                                                                                                                                                                        |
| 03 Inbox                                                              | `Inbox`        | `GET /v1/sessions`, then each session's open questions and secret requests                                                                                                                                                     |
| 04 Chats, 04b Chats swipe, 04c Chats preview                          | `Chats`        | `GET /v1/sessions` (and `?archived=true`), `PATCH` rename, `POST …/archive`, `…/unarchive`                                                                                                                                     |
| 05 Search                                                             | `Chats`        | `GET /v1/sessions/search?query=`: every chat, archived too, matched on title, repository or newest message. Each result says which field matched, with a snippet for a message match. It does not search inside older messages |
| 06 Settings, 06b Environment                                          | `Settings`     | `/v1/environments` and its variables and network secrets                                                                                                                                                                       |
| 07 New chat, 07b Model picker, 08 Repo picker                         | `NewChat`      | `POST /v1/sessions`, then `POST …/messages`                                                                                                                                                                                    |
| 09 Chat running, 13 Chat done, 10b Question answered                  | `Transcript`   | `GET …/events` (SSE), `GET …/history`                                                                                                                                                                                          |
| 09b Retry, steer, images, 09d Message taken back, 09e Voice listening | `Composer`     | `POST …/messages` with `mode: "steer"`, attachment `PUT`s, `POST …/cancel`                                                                                                                                                     |
| 09c To-dos                                                            | `Transcript`   | `Session.todos`                                                                                                                                                                                                                |
| 10 Chat question, 11 Secret request                                   | `Requests`     | `POST …/questions/:id`, `POST …/secret-requests/:id`                                                                                                                                                                           |
| 12 Command output, 17 Work log                                        | `WorkLog`      | Transcript entries; a tool's images are `ToolActivity.images` (`{ attachmentId, mediaType }`), fetched with `GET …/attachments/:attachmentId`                                                                                  |
| 15 Chat menu, 15b Chat menu while running                             | `ChatMenu`     | `PATCH` rename, `POST …/compact`, `POST …/archive`, `POST …/cancel`                                                                                                                                                            |
| 16 Session panel, 16b Background commands                             | `SessionPanel` | `Session.usage`, `Session.backgroundCommands`, `…/background-commands/:id/output`, `…/stop`                                                                                                                                    |
| 18 Changes, 18b Compare                                               | `Changes`      | `GET …/changes`, `GET …/changes/refs`                                                                                                                                                                                          |
| 19 Files, 19b File view                                               | `Files`        | `GET …/files`, `…/files/search`, `…/files/content`                                                                                                                                                                             |

### States (board rows 3 and 4)

Each state is its own artboard below the main rows, again with a Latte and a Mocha twin. Build each one as a
state of its parent screen, in the parent's feature folder, and give it a gallery entry (`-state archived`).

| Parent        | State artboards                                                                                           | Driven by                                                                                                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chats         | 04d Chats archived, 04e Chats archived swipe, 04f Chats empty, 04g Chats offline                          | `?archived=true`, `…/unarchive`, an empty list, no connection                                                                                                                                              |
| Inbox, Search | 03b Inbox empty, 05b Search no results                                                                    | Empty results                                                                                                                                                                                              |
| New chat      | 07c New chat without a key                                                                                | No stored model key                                                                                                                                                                                        |
| Transcript    | 13b Message menu, 13c Edit message, 13d Edit confirm                                                      | `POST …/rewind`, then a normal message. Offered only while the chat is idle                                                                                                                                |
| Transcript    | 13e Run failed, 13f Run failed, needs you, 13g Model refused, 09f Retrying                                | `Session.run` of kind `failed` (by `code`) and `retrying`                                                                                                                                                  |
| Transcript    | 13h Compacting, 13i Compacted, 13j Compaction failed                                                      | `Session.compaction`, the compaction head marker, `Session.compactionFailure`                                                                                                                              |
| Transcript    | 09g Outcome unknown, 09h Sandbox starting                                                                 | A tool entry with outcome `uncertain`; `workspace.state` of `starting`                                                                                                                                     |
| Session panel | 16c Panel, sandbox asleep                                                                                 | `workspace.state` not `running`                                                                                                                                                                            |
| Changes       | 18c Changes waking, 18d Changes cut short, 18e No changes, 18f Sandbox deleted, 18g Wake blocked by limit | A read of a sleeping sandbox (it wakes), `truncated` and a null `patch`, an empty list, `workspace.state` of `deleted`, the error `sandbox_limit_reached` (409, with `limit`; the same state serves Files) |
| Files         | 19c Files waking, 19d Files cut short, 19e File too large, 19f Binary file                                | A read of a sleeping sandbox (it wakes), `truncated`, `FileContent` kinds                                                                                                                                  |

Behaviour a still picture can't show, all from the board's Read me:

- The composer's last button is Stop while the agent runs and the box is empty, and Send once there is text or the
  agent is idle. With text typed during a run, Stop is the first row of the "…" menu, and stopping keeps the draft.
- A message sent during a run always steers. There is no queue option.
- Tapping a waiting message takes it back into the composer: cancel that one pending input by its run ID and put
  its `restoredMessages` text and images in the composer. If the composer had a draft, keep that draft in the pill
  ("Draft kept · Tap to restore"). If the model took the message first, the pill simply becomes a sent message.
- A file link in a reply (`src/theme.ts:42`) opens the file view at that line. A pull request or issue link opens
  with `UIApplication.open`, so the GitHub app takes it.
- The title pill pulls down the session panel. "…" holds actions only.
- Voice is on-device transcription into the composer; nothing leaves the phone. Cloud transcription is a later
  pass, so keep the transcriber behind one small protocol. While listening (09e) the composer's bottom row becomes
  cancel, a live wave, the elapsed time and a done button. Words appear as they are heard, unsettled ones in grey.
  Cancel throws the words away, done keeps them in the composer, and voice never sends by itself.
- Selecting text in a reply offers "Quote in reply". Each message is one VoiceOver element. Code wraps at spaces
  with a hanging indent.

Parked, so not drawn and not built (the Backlog column of the Cloud SWE project in Linear): per-turn diffs, restoring code on rewind, a terminal,
computer use, other model providers, an in-app pull request and issue viewer. Loading states are not drawn either:
build plain system-styled ones (a `ProgressView`, or redacted placeholder rows for lists) and list them in your
report so the user can review them.

## Newer server parts

These were added for this design and are on `main`. Read their shapes from `protocol/`; never copy one from this
table.

| Design need                   | What the server has                                                                                                                                                                                                                                                                      | Fixtures                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Thinking effort, three models | `Session.model` is `{ provider, id, effort }`, effort `low` to `max`. `PATCH /v1/sessions/:id` takes a title, a model, or both, and a model change applies from the next model request. The server's default effort is `high`; the design opens on Medium, so send the effort explicitly | `Session.json` and the responses that hold one                         |
| Repository on a chat row      | `SessionSummary.baseRepo` is `{ url, name }` or null                                                                                                                                                                                                                                     | `ListSessionsResponse.json`                                            |
| Files                         | `GET …/files?path=` (one folder), `…/files/search?query=`, `…/files/content?path=` (text, binary or too large)                                                                                                                                                                           | `DirectoryListing.json`, `FileSearchResult.json`, `FileContent.*.json` |
| Search                        | `GET /v1/sessions/search?query=&limit=&cursor=` answers `{ results: [{ session, match }], nextCursor }`                                                                                                                                                                                  | `SearchSessionsResponse.json`                                          |
| Changes                       | `GET …/changes?scope=branch\|uncommitted\|commit&base=&commit=&repo=&patches=`; `patches=false` gives the totals for the panel row. `GET …/changes/refs` lists branches (remote ones marked) and recent commits                                                                          | `Changes.json`, `GitRefs.json`                                         |

Every one of these answers can be cut short, and says so. Show a plain "Showing the first …" line when it is:

- A folder listing and a file search carry `truncated`. A file's content is `text`, `binary` or `too_large`.
- Changes carry `truncated` (over 1,000 changed files, 5,000 untracked files, or too much diff text), and each
  file carries `patchTruncated`. A file's `patch` can be null even when patches were asked for: show its name and
  counts with "Diff not shown".
- Error codes: `path_not_found`, `repo_not_found` and `ref_not_found`, plus the three for a sandbox that can't be
  read (see the first limit below).

Three limits to design around:

- **Opening Files or Changes on a sleeping sandbox wakes it** (decided 2026-12-03). The read waits a few
  seconds while the sandbox wakes, then answers 200: show "Waking the sandbox…" (18c, 19c) while
  `workspace.state` is not `running` and the read is in flight. There is no retry loop and no run starts.
  Looking counts as activity: the sandbox sleeps again after its idle time (about six minutes) with no reads and
  no run. Never show that number. The errors:
  409 `sandbox_limit_reached` when too many sandboxes are running (18g, offers Try again), 409 `sandbox_deleted`
  when it was deleted after a long sleep (18f; a read never brings it back, a message does), and 503
  `sandbox_unreachable` when the wake or the read failed (try again).
- **Each read keeps the sandbox awake longer, which costs money.** Load on open and on pull to refresh. Never poll.
- **No per-turn diffs.** The server doesn't keep a snapshot per turn, so the Compare sheet (18b) offers branch
  changes, uncommitted work and one commit only.

Phase 2 builds Files and Changes on fixture data like every other screen; Phase 3 moves them to the real calls.

## Code layout

```
ios/CloudSWE/
  App/            entry point, root navigation, tab bar, deep links, launch-argument switches
  Protocol/       Codable models, one file per protocol area, open enums
  Networking/     APIClient, auth and Keychain, SSE client, operation IDs and retry
  Stores/         @Observable state: SessionListStore, ConversationStore (the stream reducer), EnvironmentStore
  DesignSystem/   tokens (Latte, Mocha), type styles, shared components
  Features/<Name>/  one folder per row of the screens table
  Preview/        sample data built from protocol/fixtures, and the screen gallery
ios/CloudSWETests/  Swift Testing: fixture decoding, the stream reducer, stores
ios/design/         exported board images and markup, one pair per artboard
```

Three ideas keep the workers independent:

- **Screens talk to stores through protocols**, declared in Phase 0. A screen takes its store by initializer, so it
  runs on sample data with no network.
- **A screen gallery.** A debug-only launch argument opens any screen directly on sample data in either theme,
  for example `-screen chats -state default -theme mocha`. A worker checks its screen with one launch and one
  screenshot, and nobody has to tap through the app.
- **One Simulator per worker**, made with `xcrun simctl create`, and its own `-derivedDataPath`, so builds and
  screenshots never collide.

## Phases

Run each phase's tasks in parallel, each worker in its own worktree. A worker's worktree starts at `main`, so its
first command is `git reset --hard <your branch tip>`. Merge every worker's branch into your branch before the
next phase starts, build, and run the tests. Post a numbered plan first and mark progress against it.

### Phase 0. Setup (you, alone)

1. Branch `ios-client` from `main`. Check the app builds and runs on a Simulator. The scheme is `CloudSWE`, the
   bundle ID is `com.anmolhurkat.CloudSWE` (never change it), and the target is iOS 27.2 with Swift 6 and
   main-actor isolation already set.
2. Register the URL scheme `com.anmolhurkat.cloudswe`: sign-in only accepts the redirect
   `com.anmolhurkat.cloudswe:/sign-in`. Add a `CloudSWETests` unit test target, also as a synced folder. These are
   the only project-file edits in the whole build.
3. Export the design pack: for every artboard on the page, save a screenshot and its markup (`get_screenshot`,
   `get_jsx`) to `ios/design/<artboard name>.png` and `.jsx.txt`. Workers read these and never need Paper.
4. Write the shared contracts and commit them: the folder skeleton, the store protocols, the navigation routes,
   the launch-argument parser and an empty screen gallery. Keep them small; they are frozen after this phase.
5. Ask the user for the server's base URL for debug builds.

### Phase 1. Foundations (4 workers)

| Task               | Owns                              | Done when                                                                                                                                                                                                                             |
| ------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Protocol models | `Protocol/`, tests                | Every file in `protocol/fixtures/` decodes in a test; unknown enum values and variants survive                                                                                                                                        |
| B. Design system   | `DesignSystem/`                   | Tokens for both themes; components used on more than one screen (glass circle button, title pill, chip, list row, sheet header, menu row, code text, status dot, composer shell), each in the gallery                                 |
| C. Networking      | `Networking/`                     | API client with typed errors from `ApiError`, PKCE sign-in, Keychain token, operation IDs with same-ID retry, SSE client with `Last-Event-ID`; tested against a stub `URLProtocol`                                                    |
| D. Stream reducer  | `Stores/ConversationStore`, tests | Applies `snapshot`, `session`, `entries`, `live` exactly as the ten numbered rules in `protocol/README.md` say, including the gap check, the 30-second dead-connection rule and the rewind switch; tested by replaying fixture events |

B and D need A's types: have A commit a first cut of the models early, or give B and D the fixture JSON and merge.

### Phase 2. Screens (up to 8 workers at a time)

One worker per feature folder from the screens table, each on sample data from `Preview/`. `Transcript` and
`Composer` are the two largest; start them first and give each its own worker. A worker is done when each of its
screens is in the gallery, in each state the board shows, and its screenshots in both themes match the board
images side by side at 402 by 874 points.

### Phase 3. Live wiring (3 or 4 workers)

| Task                                                 | Covers                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Sign-in, API key, chat list, search, archive, rename | Real calls, pull to refresh, paging                                                               |
| New chat and the live conversation                   | Create, send, steer, stop, take back, images, reconnect after the app returns from the background |
| Requests and the inbox                               | Questions, secret requests, the inbox count, deep link into the chat                              |
| Panel screens                                        | Background command output and stop, usage, Changes and Files on the real routes                   |

### Phase 4. Proof (parallel, then you)

1. **Look at every screen.** A worker per group of screens launches each one in both themes, at the default and
   the largest text size, and compares it to its board image. Mismatches go back as a list with both images.
2. **Review.** Two reviewers on the full diff with the `review` skill, given the code and not your conclusions.
3. **Accessibility pass:** VoiceOver order and labels, 44-point targets, reduced motion.
4. **Drive one real chat** yourself with Appium (`ios/scripts/wd.ts`): sign in, start a chat on the scratch repo,
   steer it, answer a question, stop it, open Changes and Files, archive it. Read the server logs for errors.
5. Open a pull request following `.github/pull_request_template.md`. Don't merge it.

## Subagents

- Sonnet at high effort for screens and wiring. Opus at high effort for the stream reducer, networking and
  reviews. Haiku at medium for the design-pack export and other mechanical work. Never Fable.
- Brief each worker with: its task row, its folders, this file's path, the design-pack files for its screens, the
  skills to load, the commit to reset to, and the report format below. Don't retype what the files already say.
- Report format: what was built, the screenshot paths, what differs from the board and why, what it needs from
  shared code, and the commits. A worker that hits a blocker stops and reports; it doesn't work around it.

## What needs the user

- The debug server URL, and a GitHub sign-in on the Simulator for the real-chat proof.
- Any place the board can't be matched with system controls: show both options and ask.
- Anything the server doesn't send that a screen needs.

## Commands

```sh
SIM=$(xcrun simctl create "cloudswe-<worker>" "iPhone 17")   # 402 x 874 points, scale 3
xcrun simctl boot $SIM
xcodebuild -project ios/CloudSWE.xcodeproj -scheme CloudSWE -destination id=$SIM -derivedDataPath <scratch>/dd build 2>&1 | grep -E "error:|warning:"
xcrun simctl install $SIM <scratch>/dd/Build/Products/Debug-iphonesimulator/CloudSWE.app
xcrun simctl launch --terminate-running-process $SIM com.anmolhurkat.CloudSWE -screen chats -theme mocha
xcrun simctl io $SIM screenshot <scratch>/chats-mocha.png      # take one throwaway shot first
xcodebuild test -project ios/CloudSWE.xcodeproj -scheme CloudSWE -destination id=$SIM -derivedDataPath <scratch>/dd
xcrun simctl delete $SIM                                        # when the worker finishes
```

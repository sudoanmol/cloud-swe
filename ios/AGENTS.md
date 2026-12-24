# iOS rules

For `ios/`. The root [`AGENTS.md`](../AGENTS.md) applies too. Paths are from the repository root.

`ios/` is the native SwiftUI iPhone app (`ios/CloudSWE.xcodeproj`). It reaches the server only through `protocol/`, and its tests decode every sample in `protocol/fixtures/`, but not those in `without-app/`.

**Where things are:** `Features/<screen>/` holds a screen with its model and gallery entries. `Features/Chat/Transcript/` is the list of messages inside a chat. `App/` is the shell around them (tabs, routes, sheets), `Stores/` what several screens share, `Protocol/` the server's types, `Networking/` the calls, `Preview/` the sample data, and `CloudSWETests/` mirrors them all.

## Code

- **Swift 6, main-actor by default, `@Observable` models, no third-party packages** unless you name what the system lacks. Check an iOS 26 or 27 API with the Xcode MCP's `DocumentationSearch` first.
- **Never send a request twice under a new ID.** Every mutation carries an operation ID made once. No answer means the same ID again, never dropped ("Admission and recovery rules" in `protocol/README.md`).
- **Decode with tolerance.** Every enum and tagged union in an answer is open: an unknown value stays its raw string (`Open`), an unknown variant is `.unknown`.
- **No secrets in code, logs or screenshots.** The sign-in token lives in the Keychain. A saved secret's value is never shown again.
- **Every gallery file is wholly inside `#if DEBUG`.** Only a Release build shows a miss.

## Design

- **The system's pieces first:** `NavigationStack`, `TabView`, sheets with detents, `Menu`, context menus, swipe actions, `.searchable`. They bring Liquid Glass; custom glass goes only on controls that float over content.
- **Two themes, one set of tokens:** Catppuccin Latte and Mocha, following the system. No colour, font or spacing literal outside `ios/CloudSWE/DesignSystem/`; `DesignTokenUseTests` checks it.
- **Type:** Allo for text, OpenMono for code, through `DSType` only. Mono is for commands and output, file names and paths, branches, SHAs, variable and secret names and values, hosts and URLs. Everything else is Allo, repository names and counts included; a number that must not jitter takes `.monospacedDigit()`.
- **Sizes:** pick the token by what the text is, from the table in `Typography.swift`. A line under a title, or a value beside it, is one size down. Semibold marks what is new or under way, never what is selected, so a picked row keeps its width.
- **Spacing:** every `.padding(` and `spacing:` takes a `DSSpacing` step or `0`. Screens and sheets start at `DSSpacing.screenMargin`. Row heights are in `DSSize`, corners in `DSRadius`.
- **Press feedback:** `DSPressButtonStyle` with `.button` for a pill, chip or full-width button, `.row` for a row or bar, `.icon` for a round icon button; `.plain` for a bare icon or word.
- **No text that repeats the screen** (21 Dec, the owner's words: "remove any of the extra text that agents or AIs put in the UIs"). No taglines, helper text or captions for what a title, an icon or a row's place already says; if a screen needs one, fix the layout. Keep what changes a decision, what went wrong, and what a control does when nothing else shows it. The Anthropic key screen and Settings keep the text they have (21 Dec: "revert 1 and 2").

## Build and see it

Use your own derived data folder, so two agents' builds never collide:

```sh
xcodebuild build -project ios/CloudSWE.xcodeproj -scheme CloudSWE -destination id=<simulator> -derivedDataPath <scratch>/dd
xcodebuild test -project ios/CloudSWE.xcodeproj -scheme CloudSWE -destination id=<simulator> -derivedDataPath <scratch>/dd
```

Drive the Simulator with the `agent-device` CLI, never `simctl`, `idb` or Appium:

```sh
xcrun simctl install <udid> <scratch>/dd/Build/Products/Debug-iphonesimulator/CloudSWE.app
agent-device open com.anmolhurkat.CloudSWE --relaunch --udid <udid> --launch-args -sample --launch-args 1
agent-device snapshot -i            # the controls on screen, with their refs
agent-device press @e12 --settle    # then `type`, `scroll`, `back`, `longpress`
agent-device screenshot <scratch>/screen.png
agent-device close                  # when you finish
```

| Launch argument                   | Opens                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `-sample 1`                       | Sample data, signed in; each message plays a scripted answer of about 14 s    |
| `-sample worst`                   | Data that tries to break every screen: long names, huge counts, mixed scripts |
| `-sample stress`                  | A chat of 2,000 entries                                                       |
| `-screen <screen> -state <state>` | One gallery entry; `-screen gallery` lists them                               |
| `-theme latte` or `-theme mocha`  | That theme                                                                    |

**The owner's iPhone** gets a Release build from `ios/scripts/install-on-phone.sh`, over Wi-Fi too, after every merge that changes the app (21 Dec, the owner's words: "when the iOS app is merged and changed, install the updated iOS app to my phone"). The server's address comes from `ios/.server-url`, which Git ignores, so a new worktree needs its own copy; every other build talks to `http://localhost:8787`. The signing profile lasts 7 days. Agents can't drive the phone: `xcrun devicectl device capture screenshot --device <udid> --destination <png>` takes a picture, and the owner taps the rest.

**Pictures of the screens** are in `ios/screens/` of the main checkout, a sheet per part of the app, each labelled with its commit (21 Dec, the owner's words: "keep it updated when things changes"). Look there first. After a merge that changes a screen, retake its sheets from a build of `main`: `ios/scripts/screens.py <udid> <app> chat-running chat-done`. A new screen adds its gallery entry to `SHEETS` in that script.

**The code viewer** (`CodeViewer`) is a web page in a `WKWebView`: [`@pierre/diffs`](https://diffs.com), built from `ios/web` into `CodeViewer.bundle`, which is committed, so building the app needs no JavaScript. After a change there: `bun run --cwd ios/web build`. `src/payload.ts` mirrors `CodeViewerPayload.swift`, and a new language is one line in `src/languages.ts`. `build.ts` leaves out the library's other grammars and themes and its WebAssembly. It looks as T3 Code sets the library up (`DiffPanel.tsx` in `pingdotgg/t3code`): one column, no word-level highlights, sticky file headers.

## Lessons

**The chat's scrolling.** `ChatScreen` holds the rules; check a change with a seven-line first message, at `extra-extra-extra-large`, and by leaving and reopening the chat.

- A `LazyVStack` opened at the bottom can land on rows it has only estimated, and draws nothing until something changes. Scroll to the last row by its ID, again whenever it changes. `showRowsIfBlank` catches the rest.
- While every row fits on screen, never scroll to the last one: it aims above the top, and the rows drop.
- One `.defaultScrollAnchor(.bottom)` for everything makes a row the person opens shoot up from under their finger. Size changes have their own anchor, with the one for all cases behind it: without that, a turn's end left the chat blank.
- `containerSize` is only the part that shows. `contentInsets` still counts the header and dock. `scrollTo(y:)` counts from under the top inset. In a screen's first frames that inset is 0, so check where a scroll landed.
- Room under the last line goes inside the last row (`endGap`), never in the stack's padding. Room under a message held at the top is part of the content, so its bottom is not the last row.
- A row that changes its ID while it is the only one drawn blanks the chat. So a streamed answer keeps its row when it commits, a steer keeps `steer-<operationId>`, and a turn's fold line keeps `fold-<first entry ID>`.

**Speed.** A streamed word must redraw one row.

- `TranscriptRows` keeps each finished turn's rows. Anything new that changes a row must be one of its `Inputs`, or a kept turn shows the old one.
- `TranscriptRowView` is `Equatable`: a new input goes into `==`. A closure made in a `body` and passed down redraws whatever holds it, so a row keeps the closures it was drawn with, and `FollowHook` hands the dock one for good.
- `ConversationStore` publishes each part as its own stored property, set only when it differs. A new derived value goes there, never in a computed property over `state`.
- Never put voice levels in an observed property: it redrew the composer on each one.
- Compare two builds by CPU seconds over the scripted answer (`ps -o time= -p <pid>`), not late frames, and never while recording the screen. A test that compares timings takes the fastest run of each.

**SwiftUI**

- An `.alert` on a `Menu`'s content never shows: attach it to the screen that hosts the menu.
- A `.transition` inside a container that an `if` inserts never runs: keep the container and put the `if` around the view.
- A tap on an answer's text never reaches a SwiftUI gesture, because UIKit's text view keeps it: add a recogniser to the scroll view, as `KeyboardDismissOnTap` does.
- A text field disabled while it has the keyboard takes it back when it is enabled again, even in a sheet that is closing: call `UIApplication.dismissKeyboard()` before disabling it.
- A large-title toolbar item moves with pull to refresh. One that must stay is `.topBarLeading` on an `.inline` bar.
- Hiding the navigation bar loses both swipes back; `SwipeBack` brings them back.
- `Tab(role: .search)` becomes the search field only with `.tabViewSearchActivation(.searchTabSelection)`, and `.searchable` goes inside that tab's stack.
- An object in `@State` that keeps a closure over its view is never freed. Hold it only while the view shows, and count with `heap <pid>` after opening the screen ten times.
- `.task` is cancelled when its view leaves, with the read it awaits. A read that callers share is the store's own `Task`.
- Apple's Markdown parser drops the code mark inside a link's text; `MarkdownView` adds it back for file links.

**Swift and tests**

- Tests are main-actor too: a data type, pure helper or anything a `@Sendable` closure calls must be `nonisolated`.
- `#expect` can't hold a call to a mutating method: put its result in a `let`.
- `JSONEncoder` changes key order between calls: set `.sortedKeys` before comparing text. In `@pierre/diffs`, an unchanged `version` or `cacheKey` means unchanged content.
- The sample service, gallery and tests keep nothing on the phone (`KeptAnswers.none`). To see Settings open with kept answers, launch the real app twice.

**The Simulator and Xcode**

- Boot at most two: more exhaust this Mac's memory and `xcodebuild test` hangs at 0% CPU. A test run or install replaces another agent's app, and a test run kills yours: install your build at the start of each turn.
- A blank white screenshot is a slow launch, 10 to 20 s on a busy Mac, not a crash.
- Take a new `agent-device` snapshot after every change of screen. Its refs go stale with the keyboard up, and do nothing on a SwiftUI `Menu`: press those by coordinates. `fill` can't clear a field.
- `agent-device` presses work only from the folder its session was opened in.
- Anything copied in a booted Simulator, by a test too, replaces the Mac's clipboard.
- `agent-device record` keeps about three frames: use `xcrun simctl io <udid> recordVideo`.
- The edge swipe back can't be made on the Simulator: use `agent-device gesture pan 150 450 250 0 500`, and the phone for the edge.
- Every Simulator "unavailable" after an update: `killall -9 com.apple.CoreSimulator.CoreSimulatorService`, then list again after 20 s.
- `project.xcproj` is Xcode's JSON format, and `CloudSWE/` and `CloudSWETests/` are synced folders: a new file needs no project edit.

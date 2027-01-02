# Web app rules

For `web/`, the one client: a website that installs like an app. The root [`AGENTS.md`](../AGENTS.md) applies too. What the server promises a client: [`protocol/README.md`](../protocol/README.md). Why these tools: [`docs/decisions.md`](../docs/decisions.md#the-web-app). Paths are from this folder.

## Where things go

| Path                             | Holds                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `src/main.tsx`                   | The start: the live socket, the router's settings                                                                   |
| `src/routes/`                    | One file per page. `routeTree.gen.ts` is written from them by the build                                             |
| `src/live/`                      | The one connection to the server (`socket.ts`), and a file per topic that puts what arrives in the query cache      |
| `src/data/`                      | What is asked for: requests, queries, what a page's loader starts, and the choices this browser remembers           |
| `src/sidebar/`                   | The chats: how they are grouped (`groups.ts`), their rows, the search and deleting one                              |
| `src/home/`, `src/composer/`     | The page of a new chat; the field a message is written in, with its pickers, its draft and the uploads of its files |
| `src/chat/`                      | An open chat. `turns.ts` says what the transcript shows and what is folded, `steps.ts` says a tool call in words    |
| `src/environments/`              | The form of an environment, and reading a pasted `.env` file                                                        |
| `src/setup/`                     | What has to be there before the first chat: GitHub and a model                                                      |
| `src/settings/`                  | The dialog with the setup's parts again, and the account                                                            |
| `src/art/`                       | The clouds and the agent as small drawings, by day and by night                                                     |
| `src/login/`                     | The login: the page, and its sky, which is a shader (`shader.ts`) and small drawings (`agent.ts`)                   |
| `src/ui/`                        | Parts that several pages use                                                                                        |
| `src/tokens.stylex.ts`           | Colours, light and dark, fonts, curves and the stepped corner                                                       |
| `src/base.css`                   | The font and the reset. The rest is StyleX, but for `src/chat/markdown.css`: its elements are a library's           |
| `src/updates.ts`, `worker/sw.ts` | The installed app: opening without a network, moving to a new build                                                 |
| `scripts/`                       | The end of the build (`finish-build.ts`), its limits (`budget.ts`), and what of a library stays out of it           |
| `test/`, `e2e/`                  | Unit tests on Bun; Playwright on the built app and a real server (`server/test/support/browser-server.ts`)          |

## Commands

From the root: `bun run dev` starts the server and this, at `http://localhost:8787`, which is `APP_URL` too, so signing in comes back here. The server itself is behind it, on 8788. To open it on a phone too, run `tailscale serve --bg --https=8787 http://localhost:8787`, make `https://<machine>.<tailnet>.ts.net:8787` the `APP_URL`, and add its callback to the GitHub App. That is then the address on every device: signing in and changes are refused at `localhost`. A phone gets the last build there, once there is one, because the live version is hundreds of files that it loads anew each time, 22 MB in all. So after a change run `bun run --cwd web build` and start the server again (2026-12-31). `bun run e2e` builds and runs the browser tests (once per machine: `bun x --bun playwright install chromium webkit`, in `web/`). `bun run doctor` runs React Doctor.

## Fast is the feature (2026-12-30)

- **Everything has its code before it is asked for** (2026-12-31). Once the first page is there, `loadAhead` (`src/ui/part.ts`) loads every other page and every part made with `part(() => import('./x.tsx'))`. Use `part` for whatever opens or is large, never `lazy`, which waits for the press.
- **The page before never stays under the next one's address** (2026-12-31): if the code isn't there within 50 ms, its place is empty (`src/main.tsx`). `e2e/pages.e2e.ts` holds code back to see that, and walks between all pages.
- **Data starts with the code.** What a page can't do without is asked for in its route's `loader`, which stays in the first file while the component is split off. A panel beside it gets its own `Suspense` boundary, and never holds the page up.
- **Limits that fail the build** (`scripts/budget.ts`, Brotli): 150 kB of JS on a first visit, 50 kB of a route's own, 20 kB of CSS on a first visit.
- **Targets for three of four visits:** the main content within 2.5 s (LCP), an answer to a tap within 200 ms (INP), a layout shift of 0.1 at most (CLS), and a page already loaded within 200 ms. `e2e/speed.e2e.ts` holds a slow phone to them, except for INP, which only real use shows.

## Rules

- **What the server sends by itself is never asked for again.** Such a query has `skipToken` and lives in `src/live/`. No polling, and no refetch after a change: the change comes back over the socket.
- **Import only types from `@cloud-swe/protocol`,** and code only from its `apply.ts`. A schema brings zod into the first load.
- **No inline script, and nothing from another host:** the page's policy refuses them (`server/src/web-app.ts`). Styles in the page are let in for libraries only.
- **The service worker keeps the app's own files only,** never an answer of the API.
- **A page moves to a new build while it is hidden, and only when nothing would be lost** (2027-01-01, `src/updates.ts`). A dialog, a picked answer and a filled field hold it by themselves, so a field needs a `placeholder`, and `data-kept` if its text outlives the page. What else a person has begun has `data-begun`, such as a sign-in that goes on in another tab. What the page doesn't show says so with `stayWhile`, as the uploads do.
- **Three fonts** (2026-12-31, `src/tokens.stylex.ts`): Geist Sans for the app, Geist Mono for code and what is like it, Geist Pixel for the name and the headings of pages, at the sizes of `pixelSize` only.
- **Nothing bounces at its ends** (2026-12-31). Whatever scrolls has `overscrollBehaviorY: 'none'`, and the page has it from the plain stylesheet.
- **An error shows where it happened.** One that has no place on the page is a toast (2026-12-31): a query's or a mutation's becomes one by itself, and for others there is `showError` (`src/ui/toast.ts`).
- **What opens is a file of its own:** a menu, a dialog, the search, the form and the toasts. Base UI's popups alone would take a third of the first visit's limit. A picker shows a button that looks the same until its code is there, and keeps a press. What a toast says is kept too (`src/ui/toast.ts`).
- **The sidebar leaves out no chat that isn't settled.** "Needs you" holds those that can't go on without the person, the rest stand below it without a heading, "Working" and "Settled" lie at its bottom, and settled ones are asked for a page at a time.
- **A phone shows the list or a page, never both:** `/` is the list there, and a computer shows a new chat beside it.
- **A phone has the computer's sizes of text, buttons and fields** (2026-12-31). A small button only takes a finger's touch a little around it (`src/ui/button-look.ts`), and the rows of a menu are 4 pixels higher. `src/main.tsx` keeps iOS from zooming into a field because of its small text.
- **What can't be undone is red,** in a menu too (2026-12-31, `popup.danger`).
- **Check every new or changed screen against the `deslop-ui` skill** (2026-12-31, `.agents/skills/`): no helper text that isn't needed to act, no separator characters, no status that repeats its heading, monospace only for code, keys and commands. Chosen against it: the clouds and the login's sky, and choices remembered in the browser instead of the address.
- **The chat's frame is in the first load, and its transcript, questions and changes are not** (`src/chat/parts.ts`): they bring the libraries for Markdown and diffs. The loader asks for the transcript's code together with the data.
- **Dialogs, menus, toasts and the like are [Base UI](https://base-ui.com)'s,** with our own StyleX.
- **A tool the page needs is a `devDependency`.** The server gets the finished files, and would install the others.
- **A request with an operation ID is asked until the server answers** (2027-01-01), with `untilAnswered` (`src/data/until-answered.ts`). `isRefusal` says what is an answer: not an `internal_error`, which can come after the work was done. What holds up others gives up after a few of those (`mostFaults`). What must outlive the page is also kept in `src/composer/errands.ts`.
- **Files upload as soon as they are attached,** in `src/composer/uploads.ts`, outside React: they go on when the page changes. A message may name only files whose `upload` is `ready`.

## Lessons

- React Compiler leaves out a component it can't take without a word. Here that fails the build (`panicThreshold`).
- React Compiler can't take a default value in destructured props: write `const { size } = props` and `size ?? 'small'`.
- A route's limits count the code of the routes around it too (`scripts/budget.ts`).
- Playwright clears `web/.playwright` at each run, so keep nothing there. The dev server must not watch it, or each test reloads the page that somebody has open (`vite.config.ts`, 2026-12-31).
- Rolldown splits what two files share into a third. A central list of `import()`s of parts made the first visit 2 kB larger that way, so each part is named where it is used (2026-12-31).
- The router's `scrollRestoration` also puts back what scrolled inside a page, and moves an open chat away from its end. It is off (2026-12-31).
- WebKit lets no test answer a request that goes through a service worker: block those in such a test.
- An effect's arrow function has braces when it calls into the page: Chromium's `scrollIntoView` returns a promise, which React then calls as the clean-up, and the page crashes.
- React Compiler can't take an `import()` inside a component: put it in a function outside.
- The file of Geist Pixel holds ASCII, curly quotes, dashes, `…` and `·`, at 3 kB of the original's 28. For more, cut it again from the `geist` package: `pyftsubset GeistPixel-Square.woff2 --unicodes=… --layout-features=kern --no-hinting --flavor=woff2` (`uv run --with fonttools --with brotli`).
- On an iPhone's home screen the page begins below the status bar, and `100vh` counts that bar too: a page that high scrolls as a whole, and iOS blurs its top (measured on iOS 27: 812 points of 874, 2026-12-31). Use `var(--screen)`. Only an app that was added to a simulator's home screen from Safari's share sheet shows it, no browser does.
- That app's status bar takes its colour from an opaque element that is fixed along the page's upper edge and at least 12 pixels high, so whatever covers the whole screen has an `UpperEdge` (`src/ui/upper-edge.tsx`). A change of `theme-color` does nothing there ([WebKit bug](https://bugs.webkit.org/show_bug.cgi?id=325807), 2026-12-31).
- A phone's keyboard lies over the page and doesn't change `100dvh`. What ends at the screen's lower edge uses `var(--below)` and `var(--keyboard)`, which `src/ui/keyboard.ts` keeps right, and never `env(safe-area-inset-bottom)`.
- React shows what was behind `lazy` no sooner than 300 ms after its fallback, so load a part before it is shown.
- Playwright's `route` doesn't see a request that a redirect made: a test that opens `/v1/auth/login` ends up at the real GitHub.
- Browsers that start side by side draw a frame up to 250 ms late, while the page has changed within 5. So the timing tests run last and alone (`playwright.config.ts`): don't run them beside other work.
- The service worker fetches every file of the build on a first visit, also one that is only loaded on demand. Look at `dist/assets` after adding a library: `@pierre/diffs` alone brought 900 files for a highlighter that isn't used (`scripts/one-highlighter.ts`).
- The server holds the built app in memory: start it again after a build, also the one of the browser tests.
- `Questionnaire` hides its first question until all have mounted, unless `defaultItem` names it. Focus set before that is lost.
- In `MessageScroller`, what loads older messages stands outside `Content`: it knows that something came in above by the place of the first item.
- The message scroller goes to every `scrollAnchor` that it hasn't been to as soon as one row takes the place of another, also to those that were there when the chat opened. So only the newest message is one (`useAnchor`, 2026-12-31).
- `stylex.when.ancestor(…)` only works written out as a key inside `stylex.create`. Put in a constant first, it builds without a word and throws in the browser, which then shows nothing at all (2026-12-31).
- React Compiler keeps what is inside a row, but calls the row of every item when the list changes. A long list needs `memo` on its row, and items that stay the same object (`chat/turns.ts`, 2026-12-31).

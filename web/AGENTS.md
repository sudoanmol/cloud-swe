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
| `src/art/`                       | The clouds and the agent as small drawings, by day and by night                                                     |
| `src/login/`                     | The login: the page, and its sky, which is a shader (`shader.ts`) and small drawings (`agent.ts`)                   |
| `src/ui/`                        | Parts that several pages use                                                                                        |
| `src/tokens.stylex.ts`           | Colours, light and dark, fonts, curves and the stepped corner                                                       |
| `src/base.css`                   | The font and the reset. The rest is StyleX, but for `src/chat/markdown.css`: its elements are a library's           |
| `src/updates.ts`, `worker/sw.ts` | The installed app: opening without a network, moving to a new build                                                 |
| `scripts/`                       | The end of the build (`finish-build.ts`), its limits (`budget.ts`), and what of a library stays out of it           |
| `test/`, `e2e/`                  | Unit tests on Bun; Playwright on the built app and a real server (`server/test/support/browser-server.ts`)          |

## Commands

From the root: `bun run dev` starts the server and this, at `http://localhost:8787`, which is `APP_URL` too, so signing in comes back here. The server itself is behind it, on 8788. To open it on a phone too, run `tailscale serve --bg --https=8787 http://localhost:8787`, make `https://<machine>.<tailnet>.ts.net:8787` the `APP_URL`, and add its callback to the GitHub App. That is then the address on every device: signing in and changes are refused at `localhost`. `bun run e2e` builds and runs the browser tests (once per machine: `bun x --bun playwright install chromium webkit`, in `web/`). `bun run doctor` runs React Doctor.

## Fast is the feature (2026-12-30)

- **A page loads before it is asked for:** 50 ms after the pointer rests on its link, or on keyboard focus or touch. The router does that for every `Link`. Do the same by hand for a heavy part that isn't a page, such as an editor or a chart.
- **Data starts with the code.** What a page can't do without is asked for in its route's `loader`, which stays in the first file while the component is split off. A panel beside it gets its own `Suspense` boundary, and never holds the page up.
- **Limits that fail the build** (`scripts/budget.ts`, Brotli): 150 kB of JS on a first visit, 50 kB of a route's own, 20 kB of CSS on a first visit.
- **Targets for three of four visits:** the main content within 2.5 s (LCP), an answer to a tap within 200 ms (INP), a layout shift of 0.1 at most (CLS), and a page already loaded within 200 ms. `e2e/speed.e2e.ts` holds a slow phone to them, except for INP, which only real use shows.

## Rules

- **What the server sends by itself is never asked for again.** Such a query has `skipToken` and lives in `src/live/`. No polling, and no refetch after a change: the change comes back over the socket.
- **Import only types from `@cloud-swe/protocol`,** and code only from its `apply.ts`. A schema brings zod into the first load.
- **No inline script, and nothing from another host:** the page's policy refuses them (`server/src/web-app.ts`). Styles in the page are let in for libraries only.
- **The service worker keeps the app's own files only,** never an answer of the API.
- **Three fonts** (2026-12-31, `src/tokens.stylex.ts`): Geist Sans for the app, Geist Mono for code and what is like it, Geist Pixel for the name and the headings of pages, at the sizes of `pixelSize` only.
- **Nothing bounces at its ends** (2026-12-31). Whatever scrolls has `overscrollBehaviorY: 'none'`, and the page has it from the plain stylesheet.
- **An error shows where it happened.** One that has no place on the page is a toast (2026-12-31): a query's or a mutation's becomes one by itself, and for others there is `showError` (`src/ui/toast.ts`).
- **What opens is loaded when somebody may open it:** a menu, a dialog, the search and the form are files of their own, asked for when the pointer or the focus comes near. Base UI's popups alone would take a third of the first visit's limit. A picker shows a button that looks the same until then, and keeps a press.
- **The sidebar leaves out no chat that isn't settled.** "Needs you" holds each one that isn't at work, "Working" and "Settled" lie at its bottom, and settled ones are asked for a page at a time.
- **A phone shows the list or a page, never both:** `/` is the list there, and a computer shows a new chat beside it.
- **Check every new or changed screen against the `deslop-ui` skill** (2026-12-31, `.agents/skills/`): no helper text that isn't needed to act, no separator characters, no status that repeats its heading, monospace only for code, keys and commands. Chosen against it: the clouds and the login's sky, and choices remembered in the browser instead of the address.
- **The chat's frame is in the first load, and its transcript, questions and changes are not** (`src/chat/parts.ts`): they bring the libraries for Markdown and diffs. The loader asks for the transcript's code together with the data.
- **Dialogs, menus, toasts and the like are [Base UI](https://base-ui.com)'s,** with our own StyleX.
- **A tool the page needs is a `devDependency`.** The server gets the finished files, and would install the others.
- **Files upload as soon as they are attached,** in `src/composer/uploads.ts`, outside React: they go on when the page changes. A message may name only files whose `upload` is `ready`.

## Lessons

- React Compiler leaves out a component it can't take without a word. Here that fails the build (`panicThreshold`).
- React Compiler can't take a default value in destructured props: write `const { size } = props` and `size ?? 'small'`.
- A route's limits count the code of the routes around it too (`scripts/budget.ts`).
- Playwright clears `web/.playwright` at each run, so keep nothing there.
- WebKit lets no test answer a request that goes through a service worker: block those in such a test.
- An effect's arrow function has braces when it calls into the page: Chromium's `scrollIntoView` returns a promise, which React then calls as the clean-up, and the page crashes.
- React Compiler can't take an `import()` inside a component: put it in a function outside.
- The file of Geist Pixel holds ASCII, curly quotes, dashes, `…` and `·`, at 3 kB of the original's 28. For more, cut it again from the `geist` package: `pyftsubset GeistPixel-Square.woff2 --unicodes=… --layout-features=kern --no-hinting --flavor=woff2` (`uv run --with fonttools --with brotli`).
- In an app on the home screen `100dvh` is too short on a cold start. Use `var(--screen)`.
- React shows what was behind `lazy` no sooner than 300 ms after its fallback, so load a part before it is shown.
- Playwright's `route` doesn't see a request that a redirect made: a test that opens `/v1/auth/login` ends up at the real GitHub.
- Browsers that start side by side draw a frame up to 250 ms late, while the page has changed within 5. So the timing tests run last and alone (`playwright.config.ts`): don't run them beside other work.
- The service worker fetches every file of the build on a first visit, also one that is only loaded on demand. Look at `dist/assets` after adding a library: `@pierre/diffs` alone brought 900 files for a highlighter that isn't used (`scripts/one-highlighter.ts`).
- The server holds the built app in memory: start it again after a build, also the one of the browser tests.
- `Questionnaire` hides its first question until all have mounted, unless `defaultItem` names it. Focus set before that is lost.
- In `MessageScroller`, what loads older messages stands outside `Content`: it knows that something came in above by the place of the first item.
- The message scroller goes to every `scrollAnchor` that it hasn't been to as soon as one row takes the place of another, also to those that were there when the chat opened. So only the newest message is one (`useAnchor`, 2026-12-31).

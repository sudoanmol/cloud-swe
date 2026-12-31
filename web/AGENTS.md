# Web app rules

For `web/`, the one client: a website that installs like an app. The root [`AGENTS.md`](../AGENTS.md) applies too. What the server promises a client: [`protocol/README.md`](../protocol/README.md). Why these tools: [`docs/decisions.md`](../docs/decisions.md#the-web-app). Paths are from this folder.

## Where things go

| Path                             | Holds                                                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/main.tsx`                   | The start: the live socket, the router's settings                                                              |
| `src/routes/`                    | One file per page. `routeTree.gen.ts` is written from them by the build                                        |
| `src/live/`                      | The one connection to the server (`socket.ts`), and a file per topic that puts what arrives in the query cache |
| `src/login/`                     | The login: the page, and its sky, which is a shader (`shader.ts`) and small drawings (`agent.ts`)              |
| `src/ui/`                        | Parts that several pages use                                                                                   |
| `src/tokens.stylex.ts`           | Colours, light and dark, fonts, curves and the stepped corner                                                  |
| `src/base.css`                   | The font and the reset, and nothing else: the rest is StyleX                                                   |
| `src/updates.ts`, `worker/sw.ts` | The installed app: opening without a network, moving to a new build                                            |
| `scripts/`                       | The end of the build (`finish-build.ts`) and its limits (`budget.ts`)                                          |
| `test/`, `e2e/`                  | Unit tests on Bun; Playwright on the built app and a real server (`server/test/support/browser-server.ts`)     |

## Commands

From the root: `bun run dev` starts the server and this, at `http://localhost:8787`, which is `APP_URL` too, so signing in comes back here. The server itself is behind it, on 8788. `bun run e2e` builds and runs the browser tests (once per machine: `bun x --bun playwright install chromium webkit`, in `web/`). `bun run doctor` runs React Doctor.

## Fast is the feature (2026-12-30)

- **A page loads before it is asked for:** 50 ms after the pointer rests on its link, or on keyboard focus or touch. The router does that for every `Link`. Do the same by hand for a heavy part that isn't a page, such as an editor or a chart.
- **Data starts with the code.** What a page can't do without is asked for in its route's `loader`, which stays in the first file while the component is split off. A panel beside it gets its own `Suspense` boundary, and never holds the page up.
- **Limits that fail the build** (`scripts/budget.ts`, Brotli): 150 kB of JS on a first visit, 50 kB of a route's own, 20 kB of CSS on a first visit.
- **Targets for three of four visits:** the main content within 2.5 s (LCP), an answer to a tap within 200 ms (INP), a layout shift of 0.1 at most (CLS), and a page already loaded within 200 ms. `e2e/speed.e2e.ts` holds a slow phone to them, except for INP, which only real use shows.

## Rules

- **What the server sends by itself is never asked for again.** Such a query has `skipToken` and lives in `src/live/`. No polling, and no refetch after a change: the change comes back over the socket.
- **Import only types from `@cloud-swe/protocol`,** and code only from its `apply.ts`. A schema brings zod into the first load.
- **No inline script or style element, and nothing from another host:** the page's policy refuses them (`server/src/web-app.ts`).
- **The service worker keeps the app's own files only,** never an answer of the API.
- **Three fonts** (2026-12-31, `src/tokens.stylex.ts`): Geist Sans for the app, Geist Mono for code and what is like it, Geist Pixel for the start page, at the sizes of `pixelSize` only.
- **An error shows where it happened.** One that has no place on the page is a toast (2026-12-31): a query's or a mutation's becomes one by itself, and for others there is `showError` (`src/ui/toast.ts`).
- **Dialogs, menus, toasts and the like are [Base UI](https://base-ui.com)'s,** with our own StyleX.
- **A tool the page needs is a `devDependency`.** The server gets the finished files, and would install the others.

## Lessons

- React Compiler leaves out a component it can't take without a word. Here that fails the build (`panicThreshold`).
- React Compiler can't take an `import()` inside a component: put it in a function outside.
- The file of Geist Pixel holds ASCII, curly quotes, dashes, `…` and `·`, at 3 kB of the original's 28. For more, cut it again from the `geist` package: `pyftsubset GeistPixel-Square.woff2 --unicodes=… --layout-features=kern --no-hinting --flavor=woff2` (`uv run --with fonttools --with brotli`).
- In an app on the home screen `100dvh` is too short on a cold start. Use `var(--screen)`.
- React shows what was behind `lazy` no sooner than 300 ms after its fallback, so load a part before it is shown.
- Playwright's `route` doesn't see a request that a redirect made: a test that opens `/v1/auth/login` ends up at the real GitHub.
- Browsers that start side by side draw a frame up to 250 ms late, while the page has changed within 5. So the timing tests run last and alone (`playwright.config.ts`): don't run them beside other work.

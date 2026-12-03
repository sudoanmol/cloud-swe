# Code viewer page

The web page behind `CodeDiffView` and `CodeFileView` in the iPhone app. It runs
[`@pierre/diffs`](https://diffs.com) (Shiki's JavaScript engine, no WebAssembly) in a `WKWebView`, from files
bundled in the app, with no network.

The built page is committed in `ios/CloudSWE/CodeViewer/CodeViewer.bundle`, so building the app needs no Node.
Rebuild it after changing anything here:

```sh
cd ios/web
pnpm install --frozen-lockfile
pnpm build       # writes ../CloudSWE/CodeViewer/CodeViewer.bundle
pnpm typecheck
```

This folder is its own pnpm project, outside the repository's workspace. Versions are pinned exactly.

## What the page takes

The app calls `window.codeViewer` with JSON strings (`src/payload.ts` mirrors `CodeViewerPayload.swift`):
`showDiff(payload, collapsedPaths)`, `setCollapsed(collapsedPaths)`, `showFile(payload)` and
`setAppearance(appearance)`. The page answers through the `codeViewer` message handler with `loaded`,
`rendered`, `toggle` (a header tap) and `error` (`src/bridge.ts`).

## Size

`build.ts` puts small modules in place of parts of the library the app never uses: every Shiki grammar but the
list in `src/languages.ts`, every theme but Catppuccin Latte and Mocha, and the two WebAssembly highlighters.
Grammars load the first time a file needs one. To add a language, add it to `src/languages.ts` and map its
extensions in `CodeLanguage.swift`; a Swift test checks the two agree.

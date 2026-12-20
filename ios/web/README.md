# Code viewer page

The web page behind `CodeDiffView` and `CodeFileView` in the iPhone app. It runs
[`@pierre/diffs`](https://diffs.com) (Shiki's JavaScript engine, no WebAssembly) in a `WKWebView`, from files
bundled in the app, with no network.

The built page is committed in `ios/CloudSWE/CodeViewer/CodeViewer.bundle`, so building the app needs no Node.
Rebuild it after changing anything here:

```sh
cd ios/web
bun install --frozen-lockfile
bun run build       # writes ../CloudSWE/CodeViewer/CodeViewer.bundle
bun run typecheck
```

This folder is its own project, outside the repository's workspace, with its own `bun.lock` and `bunfig.toml`. Versions are pinned exactly.

## What the page takes

The app calls `window.codeViewer` with JSON strings (`src/payload.ts` mirrors `CodeViewerPayload.swift`):
`showDiff(payload, collapsedPaths)`, `setCollapsed(collapsedPaths)`, `showFile(payload)` and
`setAppearance(appearance)`. The page answers through the `codeViewer` message handler with `loaded`,
`rendered`, `toggle` (a tap on a file's chevron) and `error` (`src/bridge.ts`).

## Look

The diff is the library's own look, set up the way T3 Code sets it up (`apps/web/src/components/DiffPanel.tsx` in
`pingdotgg/t3code`): one column, no word-level highlights, sticky file headers. The page adds only the Catppuccin
Latte and Mocha themes, OpenMono for code and file names and Allo for words and counts at the user's text size, and
the header slots T3 Code also fills: a chevron that collapses a file (the library has none) and the server's line
counts in place of the library's.

## Size

`build.ts` puts small modules in place of parts of the library the app never uses: every Shiki grammar but the
list in `src/languages.ts`, every theme but Catppuccin Latte and Mocha, and the two WebAssembly highlighters.
Grammars load the first time a file needs one. To add a language, add it to `src/languages.ts` and map its
extensions in `CodeLanguage.swift`; a Swift test checks the two agree.

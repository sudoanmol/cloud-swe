import SwiftUI

extension GalleryCatalog {
    /// The code viewer on its own, on the board's sample data: `-screen code-diff` and `-screen code-file`.
    static var codeViewer: [GalleryEntry] {
        [
            GalleryEntry("code-diff", artboard: "18 Changes") {
                CodeDiffSample(files: CodeViewerSamples.changes, collapsed: [CodeViewerSamples.testPath, CodeViewerSamples.docsPath])
            },
            GalleryEntry("code-diff", state: "cut-short", artboard: "18d Changes cut short") {
                CodeDiffSample(files: CodeViewerSamples.cutShort, footer: "Showing the first 1,000 changed files.")
            },
            GalleryEntry("code-diff", state: "fixture", artboard: "18 Changes") {
                CodeDiffSample(files: CodeViewerSamples.fixture)
            },
            GalleryEntry("code-file", artboard: "19b File view") {
                CodeFileSample(text: CodeViewerSamples.proxySource, lines: 42...46)
            },
            GalleryEntry("code-file", state: "wrap", artboard: "19b File view") {
                CodeFileSample(text: CodeViewerSamples.longSource, lines: 2...3, wrap: true)
            },
            GalleryEntry("code-file", state: "long", artboard: "19b File view") {
                CodeFileSample(text: CodeViewerSamples.longSource, lines: 1_500...1_504)
            },
        ]
    }
}

/// The diff view with a collapsed set of its own, on the board's page colour.
private struct CodeDiffSample: View {
    let files: [CodeDiffFile]
    @State var collapsed: Set<String> = []
    var footer: String?

    var body: some View {
        CodeDiffView(files: files, collapsed: $collapsed, footer: footer)
            .padding(.top, 8)
            .background(Color(uiColor: .systemGroupedBackground))
    }
}

private struct CodeFileSample: View {
    let text: String
    let lines: ClosedRange<Int>
    var wrap = false

    var body: some View {
        let path = CodeViewerSamples.proxyPath
        let count = text.split(separator: "\n", omittingEmptySubsequences: false).count - 1
        let language = CodeLanguage.forPath(path)?.name ?? "Plain text"
        CodeFileView(path: path, text: text, highlightedLines: lines, wrap: wrap, footer: "Read only. \(count) lines · \(language)")
            .padding(.top, 8)
            .background(Color(uiColor: .systemGroupedBackground))
    }
}

/// Sample data shaped like the server's (`protocol/fixtures/Changes.json`), with the board's file names.
enum CodeViewerSamples {
    static let proxyPath = "server/src/git/proxy.ts"
    static let testPath = "server/test/proxy.test.ts"
    static let docsPath = "docs/architecture.md"

    static let proxyPatch = """
        diff --git a/server/src/git/proxy.ts b/server/src/git/proxy.ts
        index 3b18e51..a1c2d3e 100644
        --- a/server/src/git/proxy.ts
        +++ b/server/src/git/proxy.ts
        @@ -41,4 +41,7 @@ export async function push
           const url = upstream(req)
        -  const res = await fetch(url, init)
        -  return res
        +  return retry(() => fetch(url, init), {
        +    attempts: 4,
        +    baseMs: 250,
        +    retryOn: [429, 502, 503],
        +  })
         }
        @@ -88,2 +91,6 @@

        +function backoff(attempt: number) {
        +  const cap = 250 * 2 ** attempt
        +  return Math.random() * cap
        +}
         export { push }

        """

    static let testPatch = """
        diff --git a/server/test/proxy.test.ts b/server/test/proxy.test.ts
        new file mode 100644
        index 0000000..b2c3d4e
        --- /dev/null
        +++ b/server/test/proxy.test.ts
        @@ -0,0 +1,6 @@
        +import { test } from 'node:test'
        +import { push } from '../src/git/proxy.ts'
        +
        +test('retries a 429', async () => {
        +  await push(new Request('https://example.com/repo'))
        +})

        """

    static let docsPatch = """
        diff --git a/docs/architecture.md b/docs/architecture.md
        index 1111111..2222222 100644
        --- a/docs/architecture.md
        +++ b/docs/architecture.md
        @@ -10,3 +10,2 @@
         ## Git proxy
        -The proxy sends each push once.
        -A 429 fails the push.
        +The proxy retries a push that GitHub limits, up to four times.

        """

    static var changes: [CodeDiffFile] {
        [
            CodeDiffFile(path: proxyPath, status: "modified", added: 38, removed: 6, binary: false, patch: proxyPatch, patchTruncated: false),
            CodeDiffFile(path: testPath, status: "added", added: 44, removed: 0, binary: false, patch: testPatch, patchTruncated: false),
            CodeDiffFile(path: docsPath, status: "modified", added: 4, removed: 6, binary: false, patch: docsPatch, patchTruncated: false),
        ]
    }

    static var cutShort: [CodeDiffFile] {
        [
            CodeDiffFile(path: proxyPath, status: "modified", added: 38, removed: 6, binary: false, patch: proxyPatch, patchTruncated: false),
            CodeDiffFile(path: testPath, status: "added", added: 44, removed: 0, binary: false, patch: nil, patchTruncated: false),
            CodeDiffFile(
                path: "docs/architecture.png", status: "added", added: nil, removed: nil, binary: true,
                patch: "diff --git a/docs/architecture.png b/docs/architecture.png\nnew file mode 100644\nBinary files /dev/null and b/docs/architecture.png differ\n",
                patchTruncated: false),
        ]
    }

    /// The three files of `protocol/fixtures/Changes.json`: a change, a pure rename and a binary file.
    static var fixture: [CodeDiffFile] {
        [
            CodeDiffFile(
                path: "src/login.ts", status: "modified", added: 2, removed: 1, binary: false,
                patch: "diff --git a/src/login.ts b/src/login.ts\nindex 3b18e51..a1c2d3e 100644\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1 +1,2 @@\n-export const expired = (at: number) => at <= Date.now();\n+// A token is still valid in the millisecond it expires.\n+export const expired = (at: number) => at < Date.now();\n",
                patchTruncated: false),
            CodeDiffFile(
                path: "src/session.ts", oldPath: "src/auth.ts", status: "renamed", added: 0, removed: 0, binary: false,
                patch: "diff --git a/src/auth.ts b/src/session.ts\nsimilarity index 100%\nrename from src/auth.ts\nrename to src/session.ts\n",
                patchTruncated: false),
            CodeDiffFile(
                path: "assets/logo.png", status: "added", added: nil, removed: nil, binary: true,
                patch: "diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nBinary files /dev/null and b/assets/logo.png differ\n",
                patchTruncated: false),
        ]
    }

    /// `proxy.ts` with lines 36 to 57 as on `19b File view`.
    static var proxySource: String {
        let head = (1...35).map { $0 == 1 ? "// The Git proxy: every push and fetch from a sandbox goes through here." : $0 % 7 == 0 ? "" : "// \($0)" }
        let body = """
            import { retry } from './retry'

            const RETRY_ON = [429, 502, 503]

            export async function push(req: Request) {
              const url = upstream(req)
              return retry(() => fetch(url, init), {
                attempts: 4,
                baseMs: 250,
                retryOn: RETRY_ON,
              })
            }

            function upstream(req: Request) {
              const { pathname } = new URL(req.url)
              return `https://github.com${pathname}`
            }

            function backoff(attempt: number) {
              const cap = 250 * 2 ** attempt
              return Math.random() * cap
            }
            """
        return (head + [body]).joined(separator: "\n") + "\n"
    }

    /// 2,000 lines, to check that scrolling stays smooth.
    static var longSource: String {
        (1...400).map { n in
            """
            export function step\(n)(input: number): number {
              const next = input * \(n) + 1 // a comment that runs a little long, to test sideways scrolling
              return next > 1_000 ? next % 1_000 : next
            }

            """
        }.joined()
    }
}

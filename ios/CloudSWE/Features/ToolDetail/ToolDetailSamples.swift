#if DEBUG
import SwiftUI

/// A step the detail sheet draws: the message that asked for it, then its result.
nonisolated struct ToolDetailSample {
    let tool: ToolActivity
    let seconds: Double
    /// Held by the live layer alone, with no entry of its own yet.
    var isLive = false
    /// The bytes of the images the tool returned, in order.
    var pictures: [Data] = []

    var session: Session { SampleState.retryChat }
    var entry: EntryID { isLive ? ToolDetail.liveID(tool.id) : "step" }
    var live: LiveState { isLive ? Sample.live(tools: [tool]) : .idle }
    var snapshot: Snapshot { TranscriptSamples.snapshot(session, entries, live: live) }

    var entries: [Entry] {
        let call = ContentBlock.ToolCall(toolCallId: tool.id, name: tool.name, arguments: tool.arguments ?? [:])
        let asked = Sample.assistant(nil, calls: [call], id: "call", at: Sample.now.addingTimeInterval(-seconds))
        return isLive ? [asked] : [asked, Entry(id: "step", createdAt: Sample.now, body: .tool(tool))]
    }

    /// The chats' service, with this step's images in it.
    var service: SampleService {
        let service = SampleService(.chats)
        service.update { state in
            for (ref, data) in zip(tool.images, pictures) {
                state.attachments[SampleAttachmentKey(id: ref.attachmentId, original: false)] = AttachmentBytes(
                    data: data, mediaType: ref.mediaType.rawValue)
            }
        }
        return service
    }
}

/// One step of each kind, shaped like what the server sends: the `read`/`edit`/`write` arguments and details, the web
/// tools' structured output, code mode's `code` and nested calls, and the Git and environment tools' arguments and
/// replies.
nonisolated enum ToolDetailSamples {
    static let proxyPath = "server/src/git/proxy.ts"
    static let databaseURL = "postgres://app:hunter2@db.internal:5432/app"

    static let command = ToolDetailSample(
        tool: Sample.toolActivity(structuredOutput: exitCode(0)), seconds: 14.2)

    static let failedCommand = ToolDetailSample(
        tool: Sample.toolActivity(
            arguments: ["command": .string("pnpm typecheck")],
            outcome: .failed(.init(message: "Command exited with code 2", output: typecheckOutput)),
            structuredOutput: exitCode(2)),
        seconds: 1.6)

    static let runningCommand = ToolDetailSample(
        tool: Sample.toolActivity(
            arguments: ["command": .string("pnpm dev")], outcome: .running(output: runOutput),
            structuredOutput: exitCode(0)),
        seconds: 8)

    @MainActor static var images: ToolDetailSample {
        ToolDetailSample(
            tool: Sample.toolActivity(
                arguments: ["command": .string("node scripts/shots.mjs")],
                outcome: .succeeded(output: "Wrote scoreboard-latte.png and scoreboard-mocha.png."),
                structuredOutput: exitCode(0),
                images: [300, 301].map {
                    ImageRef(attachmentId: AttachmentID(Sample.uuid($0)), mediaType: Open(.png))
                }),
            seconds: 3.5, pictures: [ColorScheme.light, .dark].compactMap(screenshot))
    }

    static let read = ToolDetailSample(
        tool: Sample.toolActivity(
            "read", arguments: ["path": .string(proxyPath), "offset": .number(40), "limit": .number(14)],
            outcome: .succeeded(output: proxyLines)),
        seconds: 0.4)

    static let edit = ToolDetailSample(
        tool: Sample.toolActivity(
            "edit", arguments: ["path": .string(proxyPath), "edits": edits],
            outcome: .succeeded(output: "Successfully replaced 1 block(s) in \(proxyPath)."),
            details: .object(["diff": .string(""), "patch": .string(proxyPatch), "firstChangedLine": .number(48)])),
        seconds: 0.6)

    static let failedEdit = ToolDetailSample(
        tool: Sample.toolActivity(
            "edit", arguments: ["path": .string(proxyPath), "edits": edits],
            outcome: .failed(.init(message: notFound, output: nil))),
        seconds: 0.2)

    static let write = ToolDetailSample(
        tool: Sample.toolActivity(
            "write", arguments: ["path": .string("server/test/proxy-retry.test.ts"), "content": .string(testFile)],
            outcome: .succeeded(output: "Successfully wrote to server/test/proxy-retry.test.ts")),
        seconds: 0.3)

    static let grep = ToolDetailSample(
        tool: Sample.toolActivity(
            "grep", arguments: ["pattern": .string("retry("), "path": .string("server/src")],
            outcome: .succeeded(output: grepOutput)),
        seconds: 0.2)

    static let webSearch = ToolDetailSample(
        tool: Sample.toolActivity(
            "web_search", arguments: ["query": .string("GitHub secondary rate limit retry-after")],
            outcome: .succeeded(output: nil), structuredOutput: searchResults),
        seconds: 1.8)

    static let webFetch = ToolDetailSample(
        tool: Sample.toolActivity(
            "web_fetch", arguments: ["urls": .array([.string(rateLimitsURL)])],
            outcome: .succeeded(output: fetchText)),
        seconds: 2.4)

    static let script = ToolDetailSample(
        tool: Sample.toolActivity(
            "codemode", arguments: ["code": .string(code)],
            outcome: .succeeded(output: #"{ "lines": [214, 61], "passed": true }"#),
            nestedCalls: scriptCalls + [test(.succeeded, durationMs: 2_840)]),
        seconds: 3.1)

    static let runningScript = ToolDetailSample(
        tool: Sample.toolActivity(
            "codemode", arguments: ["code": .string(code)], outcome: .running(output: nil), callID: "toolu_script",
            nestedCalls: scriptCalls + [test(.running)]),
        seconds: 4, isLive: true)

    static let git = ToolDetailSample(
        tool: Sample.toolActivity(
            "git_clone",
            arguments: ["url": .string("https://github.com/sudoanmol/bubbles"), "branch": .string("main")],
            outcome: .succeeded(output: cloneOutput)),
        seconds: 6.2)

    static let environment = ToolDetailSample(
        tool: Sample.toolActivity(
            "set_environment_variable", arguments: ["name": .string("DATABASE_URL"), "value": .string(databaseURL)],
            outcome: .succeeded(output: "Set DATABASE_URL in staging.")),
        seconds: 0.5)

    static let unknownTool = ToolDetailSample(
        tool: Sample.toolActivity(
            "image_resize",
            arguments: ["path": .string("assets/logo.png"), "width": .number(512), "keepAspect": .bool(true)],
            outcome: .succeeded(output: "Resized assets/logo.png to 512 × 512.")),
        seconds: 0.9)

    // MARK: Content

    private static func exitCode(_ code: Double) -> JSONValue { .object(["exitCode": .number(code)]) }

    private static let typecheckOutput = """
        > bubbles@0.0.0 typecheck
        > tsc --noEmit

        src/scoreboard.tsx(44,7): error TS2304: Cannot find name 'theme'.
        """

    private static let runOutput = """
        > bubbles@0.0.0 dev
        > vite

          VITE v8.0.0  ready in 412 ms

          ➜  Local:   http://localhost:5173/
          ➜  press h + enter to show help
        """

    static let proxyLines = """
        export async function forwardPush(url: string, init: RequestInit): Promise<Response> {
          const started = Date.now();
          const response = await fetch(url, init);
          if (response.status === 429) {
            log.warn('push throttled', { url, after: Date.now() - started });
          }
          return response;
        }

        export function pushURL(repo: Repo): string {
          return `https://github.com/${repo.owner}/${repo.name}.git/git-receive-pack`;
        }

        export const PUSH_LIMIT_BYTES = 32 * 1024 * 1024;
        """

    private static let edits = JSONValue.array([
        .object([
            "oldText": .string("  const response = await fetch(url, init);\n  if (response.status === 429) {"),
            "newText": .string(
                """
                  const response = await retry(() => fetch(url, init), {
                    attempts: 4,
                    retryOn: (r) => r.status === 429 || r.status >= 500,
                  });
                  if (response.status === 429) {
                """),
        ])
    ])

    private static let notFound = """
        Could not find the exact text in \(proxyPath). The old text must match exactly including all whitespace and \
        newlines.
        """

    /// The `edit` tool's patch: `createTwoFilesPatch` with file headers only and four lines of context.
    static let proxyPatch = [
        "--- server/src/git/proxy.ts",
        "+++ server/src/git/proxy.ts",
        "@@ -40,9 +40,12 @@",
        " import { retry } from '../retry.ts';",
        " ",
        " export async function forwardPush(url: string, init: RequestInit): Promise<Response> {",
        "   const started = Date.now();",
        "-  const response = await fetch(url, init);",
        "+  const response = await retry(() => fetch(url, init), {",
        "+    attempts: 4,",
        "+    retryOn: (r) => r.status === 429 || r.status >= 500,",
        "+  });",
        "   if (response.status === 429) {",
        "     log.warn('push throttled', { url, after: Date.now() - started });",
        "   }",
        "   return response;",
    ].joined(separator: "\n") + "\n"

    private static let testFile = """
        import { test } from 'node:test';
        import assert from 'node:assert/strict';

        import { forwardPush } from '../src/git/proxy.ts';

        test('a push answered 429 is sent again', async () => {
          const answers = [429, 429, 200];
          const fetch = async () => new Response(null, { status: answers.shift() });
          const response = await forwardPush('https://github.com/a/b.git', {}, { fetch });
          assert.equal(response.status, 200);
        });
        """

    private static let grepOutput = """
        server/src/git/proxy.ts:42:  const response = await retry(() => fetch(url, init), {
        server/src/git/clone.ts:88:    await retry(() => run(script), { attempts: 2 });
        server/src/retry.ts:12:export async function retry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
        server/src/sandbox/commands.ts:203:      return retry(() => dispatch(command), { attempts: 3 });
        """

    static let rateLimitsURL = "https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api"

    private static var searchResults: JSONValue {
        let rows: [(String, String, String)] = [
            (
                "Rate limits for the REST API", rateLimitsURL,
                "If you exceed a secondary rate limit, wait for the time in the retry-after header before retrying."
            ),
            (
                "Best practices for using the REST API",
                "https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api",
                "Make requests serially, and back off when you get a 403 or 429 response."
            ),
            (
                "Handling secondary rate limits · Discussion #4517",
                "https://github.com/orgs/community/discussions/4517",
                "Pushes from CI hit the limit; an exponential backoff with jitter fixed it for us."
            ),
        ]
        return .object([
            "results": .array(
                rows.map { title, url, snippet in
                    .object(["title": .string(title), "url": .string(url), "snippet": .string(snippet)])
                })
        ])
    }

    private static let fetchText = """
        Rate limits for the REST API
        https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api

        # Rate limits for the REST API

        GitHub limits the number of REST API requests that you can make within a specific amount of time.

        ## About secondary rate limits

        You may encounter a secondary rate limit if you make too many concurrent requests. If you exceed a \
        secondary rate limit, you will receive a 403 or 429 response. If the retry-after response header is \
        present, you should not retry your request until after that many seconds has elapsed.
        """

    private static let code = """
        const files = ['server/src/git/proxy.ts', 'server/src/retry.ts'];
        const texts = await Promise.all(files.map((path) => tools.read({ path })));
        const test = await tools.bash({ command: 'pnpm --filter server test proxy' });
        return { lines: texts.map((t) => t.split('\\n').length), passed: test.exitCode === 0 };
        """

    private static let cloneOutput = """
        Cloned https://github.com/sudoanmol/bubbles into bubbles.
        Cloning into 'bubbles'...
        Resolving deltas: 100% (412/412), done.
        """

    private static let scriptCalls = [
        NestedCallSummary(
            localId: 1, name: "read", argumentsPreview: #"{"path":"server/src/git/proxy.ts"}"#,
            status: Open(.succeeded), durationMs: 42, error: nil),
        NestedCallSummary(
            localId: 2, name: "read", argumentsPreview: #"{"path":"server/src/retry.ts"}"#,
            status: Open(.succeeded), durationMs: 38, error: nil),
    ]

    private static func test(_ status: NestedCallSummary.Status, durationMs: Double? = nil) -> NestedCallSummary {
        NestedCallSummary(
            localId: 3, name: "bash", argumentsPreview: #"{"command":"pnpm --filter server test proxy"}"#,
            status: Open(status), durationMs: durationMs, error: nil)
    }

    /// A small scoreboard screenshot for the images state, drawn with the design system's colours.
    @MainActor private static func screenshot(_ scheme: ColorScheme) -> Data? {
        let view = VStack(alignment: .leading, spacing: DSSpacing.xl) {
            HStack {
                Text("Scoreboard")
                    .font(DSType.title)
                Spacer()
                Text("Tonight")
                    .font(DSType.footnote)
            }
            .foregroundStyle(DSColor.textPrimary)

            HStack(spacing: DSSpacing.lg) {
                column("Team Ada", "84")
                column("Team Grace", "76")
            }
        }
        .padding(DSSpacing.xxl)
        .frame(width: 640, height: 360, alignment: .topLeading)
        .background(DSColor.background)
        .environment(\.colorScheme, scheme)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        return renderer.uiImage?.pngData()
    }

    @MainActor private static func column(_ name: String, _ score: String) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(name)
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
            Text(score)
                .font(DSType.screenTitle)
                .foregroundStyle(DSColor.textPrimary)
        }
        .padding(DSSpacing.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DSColor.surface, in: .rect(cornerRadius: DSRadius.block, style: .continuous))
    }
}
#endif

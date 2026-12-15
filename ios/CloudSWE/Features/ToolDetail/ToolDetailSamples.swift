#if DEBUG
import Foundation

/// One step of each kind for the detail views, shaped like what the server sends: Pi's `read`/`edit`/`write`
/// arguments and details, the web tools' structured output, code mode's `code` and nested calls, and the Git and
/// environment tools' arguments and replies.
nonisolated enum ToolDetailSamples {
    enum Kind: CaseIterable {
        case read, edit, write, grep, webSearch, webFetch, script, git, environment, unknownTool, failed, running

        /// The gallery state's name.
        var state: String {
            switch self {
            case .read: "read"
            case .edit: "edit"
            case .write: "write"
            case .grep: "grep"
            case .webSearch: "web-search"
            case .webFetch: "web-fetch"
            case .script: "script"
            case .git: "git"
            case .environment: "environment"
            case .unknownTool: "unknown-tool"
            case .failed: "tool-failed"
            case .running: "tool-running"
            }
        }
    }

    static let proxyPath = "server/src/git/proxy.ts"
    static let databaseURL = "postgres://app:hunter2@db.internal:5432/app"

    static func sample(_ kind: Kind) -> ToolCallSamples.CommandSample {
        let session = ToolCallSamples.commandSession
        switch kind {
        case .read:
            return step(
                "read", ["path": .string(proxyPath), "offset": .number(40), "limit": .number(14)],
                outcome: .succeeded(output: proxyLines), seconds: 0.4)
        case .edit:
            return step(
                "edit", ["path": .string(proxyPath), "edits": edits],
                outcome: .succeeded(output: "Successfully replaced 1 block(s) in \(proxyPath)."), seconds: 0.6,
                details: .object(["diff": .string(""), "patch": .string(proxyPatch), "firstChangedLine": .number(48)]))
        case .write:
            return step(
                "write", ["path": .string("server/test/proxy-retry.test.ts"), "content": .string(testFile)],
                outcome: .succeeded(output: "Successfully wrote to server/test/proxy-retry.test.ts"), seconds: 0.3)
        case .grep:
            return step(
                "grep", ["pattern": .string("retry("), "path": .string("server/src")],
                outcome: .succeeded(output: grepOutput), seconds: 0.2)
        case .webSearch:
            return step(
                "web_search", ["query": .string("GitHub secondary rate limit retry-after")],
                outcome: .succeeded(output: searchText), seconds: 1.8, structured: searchResults)
        case .webFetch:
            return step(
                "web_fetch", ["urls": .array([.string(rateLimitsURL)])],
                outcome: .succeeded(output: fetchText), seconds: 2.4,
                structured: .object([
                    "pages": .array([
                        .object(["url": .string(rateLimitsURL), "title": .string("Rate limits for the REST API")])
                    ]),
                    "truncated": .bool(false),
                ]))
        case .script:
            return step(
                "codemode", ["code": .string(script)], outcome: .succeeded(output: scriptResult), seconds: 3.1,
                nested: scriptCalls(running: false))
        case .git:
            return step(
                "git_clone", ["url": .string("https://github.com/sudoanmol/bubbles"), "branch": .string("main")],
                outcome: .succeeded(
                    output: "Cloned https://github.com/sudoanmol/bubbles into bubbles.\nCloning into 'bubbles'...\n"
                        + "Resolving deltas: 100% (412/412), done."),
                seconds: 6.2)
        case .environment:
            return step(
                "set_environment_variable", ["name": .string("DATABASE_URL"), "value": .string(databaseURL)],
                outcome: .succeeded(
                    output:
                        "Set DATABASE_URL in staging. Commands started from now on see the new value; running ones "
                        + "keep the old one."),
                seconds: 0.5)
        case .unknownTool:
            return step(
                "image_resize", ["path": .string("assets/logo.png"), "width": .number(512), "keepAspect": .bool(true)],
                outcome: .succeeded(output: "Resized assets/logo.png to 512 × 512."), seconds: 0.9)
        case .failed:
            return step(
                "edit", ["path": .string(proxyPath), "edits": edits],
                outcome: .failed(
                    .init(
                        message:
                            "Could not find the exact text in \(proxyPath). The old text must match exactly including "
                            + "all whitespace and newlines.",
                        output: nil)),
                seconds: 0.2)
        case .running:
            let call = ToolCallID("toolu_script")
            let tool = ToolActivity(
                toolCallId: call, parentToolCallId: nil, taskId: "9", name: "codemode",
                arguments: ["code": .string(script)], outcome: .running(output: nil), structuredOutput: nil,
                details: nil, nestedCalls: scriptCalls(running: true), images: [])
            let entries = [
                ToolCallSamples.calls(
                    "call", at: Sample.now.addingTimeInterval(-4),
                    [(call, "codemode", ["code": .string(script)])])
            ]
            return ToolCallSamples.CommandSample(
                session: session, entries: entries, entry: ToolDetail.liveID(call),
                live: Sample.live(tools: [tool]))
        }
    }

    private static func step(
        _ name: String, _ arguments: [String: JSONValue], outcome: ToolOutcome, seconds: Double,
        structured: JSONValue? = nil, details: JSONValue? = nil, nested: [NestedCallSummary] = []
    ) -> ToolCallSamples.CommandSample {
        let id = EntryID("step")
        let entries = [
            ToolCallSamples.calls(
                "call", at: Sample.now.addingTimeInterval(-seconds), [(ToolCallID("toolu_step"), name, arguments)]),
            ToolCallSamples.tool(
                id, at: Sample.now, name, arguments, outcome: outcome, structuredOutput: structured, details: details,
                nested: nested),
        ]
        return ToolCallSamples.CommandSample(session: ToolCallSamples.commandSession, entries: entries, entry: id)
    }

    // MARK: Content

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

    static var edits: JSONValue {
        .array([
            .object([
                "oldText": .string("  const response = await fetch(url, init);\n  if (response.status === 429) {"),
                "newText": .string(
                    "  const response = await retry(() => fetch(url, init), {\n    attempts: 4,\n"
                        + "    retryOn: (r) => r.status === 429 || r.status >= 500,\n  });\n"
                        + "  if (response.status === 429) {"),
            ])
        ])
    }

    /// Pi's `edit` patch: `createTwoFilesPatch` with file headers only and four lines of context.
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

    static let testFile = """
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

    static let grepOutput = """
        server/src/git/proxy.ts:42:  const response = await retry(() => fetch(url, init), {
        server/src/git/clone.ts:88:    await retry(() => run(script), { attempts: 2 });
        server/src/retry.ts:12:export async function retry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
        server/src/sandbox/commands.ts:203:      return retry(() => dispatch(command), { attempts: 3 });
        """

    static let rateLimitsURL = "https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api"

    static var searchResults: JSONValue {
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

    static let searchText = """
        1. Rate limits for the REST API
           https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
        """

    static let fetchText = """
        Rate limits for the REST API
        https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api

        # Rate limits for the REST API

        GitHub limits the number of REST API requests that you can make within a specific amount of time.

        ## About secondary rate limits

        You may encounter a secondary rate limit if you make too many concurrent requests. If you exceed a \
        secondary rate limit, you will receive a 403 or 429 response. If the retry-after response header is \
        present, you should not retry your request until after that many seconds has elapsed.
        """

    static let script = """
        const files = ['server/src/git/proxy.ts', 'server/src/retry.ts'];
        const texts = await Promise.all(files.map((path) => tools.read({ path })));
        const test = await tools.bash({ command: 'pnpm --filter server test proxy' });
        return { lines: texts.map((t) => t.split('\\n').length), passed: test.exitCode === 0 };
        """

    static let scriptResult = """
        { "lines": [214, 61], "passed": true }
        """

    static func scriptCalls(running: Bool) -> [NestedCallSummary] {
        [
            .init(
                localId: 1, name: "read", argumentsPreview: "{\"path\":\"server/src/git/proxy.ts\"}",
                status: Open(.succeeded), durationMs: 42, error: nil),
            .init(
                localId: 2, name: "read", argumentsPreview: "{\"path\":\"server/src/retry.ts\"}",
                status: Open(.succeeded), durationMs: 38, error: nil),
            .init(
                localId: 3, name: "bash", argumentsPreview: "{\"command\":\"pnpm --filter server test proxy\"}",
                status: Open(running ? .running : .succeeded), durationMs: running ? nil : 2_840, error: nil),
        ]
    }
}
#endif

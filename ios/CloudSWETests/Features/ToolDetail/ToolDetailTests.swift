import Foundation
import Testing
import UIKit

@testable import CloudSWE

/// Each step's detail, read from the same samples the gallery draws.
struct ToolDetailTests {
    private func detail(_ sample: ToolCallSamples.CommandSample) throws -> ToolDetail {
        try #require(ToolDetail(entries: sample.entries, live: sample.live, id: sample.entry, session: sample.session))
    }

    private func detail(command kind: ToolCallSamples.CommandKind) throws -> ToolDetail {
        try detail(ToolCallSamples.command(kind))
    }

    private func detail(_ kind: ToolDetailSamples.Kind) throws -> ToolDetail {
        try detail(ToolDetailSamples.sample(kind))
    }

    private func single(_ name: String, _ arguments: [String: JSONValue], outcome: ToolOutcome) throws -> ToolDetail {
        let entry = ToolCallSamples.tool("1", at: Sample.ago(minutes: 1), name, arguments, outcome: outcome)
        return try #require(ToolDetail(entries: [entry], id: "1", session: nil))
    }

    // MARK: Which view

    @Test func choosesAViewByTheToolsName() {
        let kinds: [String: ToolDetail.Kind] = [
            "bash": .command, "bash_background": .command, "bash_output": .command, "bash_stop": .command,
            "read": .read, "edit": .edit, "write": .write, "grep": .search, "find": .search, "ls": .search,
            "web_search": .webSearch, "web_fetch": .webFetch, "codemode": .script, "git": .git, "git_clone": .git,
            "git_set_base_repo": .git, "environment": .environment, "set_environment_variable": .environment,
            "request_network_secret": .environment, "image_resize": .other,
        ]
        for (name, kind) in kinds {
            #expect(ToolDetail.Kind(tool: name) == kind, "\(name)")
        }
    }

    // MARK: Commands

    @Test func readsTheCommandsFacts() throws {
        let detail = try detail(command: .standard)
        #expect(detail.content == .command(
            command: "pnpm --filter server test proxy", cwd: nil, output: Sample.testOutput))
        #expect(detail.sheetTitle == "Command")
        #expect(detail.status == .succeeded(code: 0))
        #expect(detail.statusLabel == "Exit 0")
        #expect(abs((detail.seconds(at: Sample.now) ?? 0) - 14.2) < 0.01)
        #expect(!detail.isRunning)
        #expect(detail.images.isEmpty)
        #expect(detail.note == nil)
        #expect(detail.copyText == Sample.testOutput)
    }

    @Test func readsAFailedCommand() throws {
        let detail = try detail(command: .failed)
        #expect(detail.status == .failed(code: 2, message: "Command exited with code 2"))
        #expect(detail.statusLabel == "Exit 2")
        #expect(abs((detail.seconds(at: Sample.now) ?? 0) - 1.6) < 0.01)
        #expect(detail.note == nil)
    }

    @Test func readsARunningCommand() throws {
        let detail = try detail(command: .running)
        #expect(detail.status == .running)
        #expect(detail.statusLabel == "Running")
        #expect(detail.isRunning)
        #expect(abs((detail.seconds(at: Sample.now) ?? 0) - 8) < 0.01)
    }

    /// The sheet redraws only when its step's detail changes: an entry the chat adds after it leaves the detail equal,
    /// and a committed step never reads the live layer, which changes with every streamed token.
    @Test func aCommittedStepIgnoresTheChatMovingOn() throws {
        let sample = ToolCallSamples.command(.standard)
        let before = try detail(sample)
        let later = ToolCallSamples.tool(
            "later", at: Sample.now, "bash", ["command": .string("ls")], outcome: .succeeded(output: "a"))

        // Outside `#require`, which reads every argument to show it on a failure.
        let after = ToolDetail(
            entries: sample.entries + [later], live: unexpectedLiveRead(), id: sample.entry, session: sample.session)

        #expect(after == before)
    }

    private func unexpectedLiveRead() -> LiveState {
        Issue.record("A committed step read the live layer")
        return .idle
    }

    @Test func readsTheImagesAToolReturned() throws {
        #expect(try detail(command: .images).images.count == 2)
    }

    @Test func saysWhenTheEntryIsGone() {
        let sample = ToolCallSamples.command(.standard)
        #expect(ToolDetail(entries: sample.entries, id: "missing", session: sample.session) == nil)
        #expect(ToolDetail(entries: sample.entries, id: "call", session: sample.session) == nil)
    }

    @Test func keepsAReasonOnlyWhenThereIsNoOutput() throws {
        let detail = try single(
            "bash", ["command": .string("node seed.mjs")],
            outcome: .uncertain(.init(operationId: "op-1", reason: "The sandbox restarted.", output: nil)))
        #expect(detail.note == "The sandbox restarted.")
        #expect(detail.statusLabel == "Outcome unknown")
        #expect(detail.content == .command(command: "node seed.mjs", cwd: nil, output: nil))
    }

    @Test func namesABackgroundCheckByItsID() throws {
        let detail = try single("bash_output", ["id": .string("bg-3")], outcome: .succeeded(output: "ready"))
        #expect(detail.content.headline == "bash_output bg-3")
    }

    @Test func keepsAnImageAfterTheFirstRead() async throws {
        let sample = ToolCallSamples.command(.images)
        let service = SampleService(.chats)
        service.update { state in
            state.sessions[sample.session.id] = sample.session
            for (ref, data) in sample.attachments {
                state.attachments[SampleAttachmentKey(id: ref.attachmentId, original: false)] = AttachmentBytes(
                    data: data, mediaType: ref.mediaType.rawValue)
            }
        }
        let ref = try #require(try detail(sample).images.first)
        let cache = ToolImageCache(service: service, session: sample.session.id)
        let first = try await cache.image(ref)
        let second = try await cache.image(ref)
        #expect(first === second)
        #expect(service.calls(to: .attachment).count == 1)
    }

    @Test func keepsTheSmallImageNotTheFullOne() async throws {
        let sample = ToolCallSamples.command(.images)
        let ref = try #require(try detail(sample).images.first)
        let large = try #require(ImageDownsamplerTests.png(width: 2576, height: 1800))
        let service = SampleService(.chats)
        service.update { state in
            state.sessions[sample.session.id] = sample.session
            state.attachments[SampleAttachmentKey(id: ref.attachmentId, original: false)] = AttachmentBytes(
                data: large, mediaType: ref.mediaType.rawValue)
        }
        let cache = ToolImageCache(service: service, session: sample.session.id)

        let thumbnail = try await cache.image(ref)
        let wide = try await cache.image(ref, shorterSide: 1024)
        let wideAgain = try await cache.image(ref, shorterSide: 1024)

        #expect(abs(min(thumbnail.size.width, thumbnail.size.height) - CGFloat(ToolImageCache.thumbnailPixels)) <= 1)
        #expect(abs(min(wide.size.width, wide.size.height) - 1024) <= 1)
        #expect(wide === wideAgain)
        #expect(service.calls(to: .attachment).count == 2, "one read per size, then from memory")
    }

    // MARK: Files

    @Test func readsTheLinesARangedReadGotBack() throws {
        let detail = try detail(.read)
        guard case .read(let path, let text, let lines, let workspace) = detail.content else {
            Issue.record("not a read")
            return
        }
        #expect(path == ToolDetailSamples.proxyPath)
        #expect(text == ToolDetailSamples.proxyLines)
        #expect(lines == 40...53)
        #expect(workspace == "cloud-swe/server/src/git/proxy.ts")
        #expect(detail.content.headline == ToolDetailSamples.proxyPath)
        #expect(detail.copyText == ToolDetailSamples.proxyLines)
        #expect(ToolDetailViewer(detail.content) != nil)
    }

    @Test func aWholeFileReadHasNoRange() throws {
        let detail = try single("read", ["path": .string("a.ts")], outcome: .succeeded(output: "x\ny"))
        guard case .read(_, _, let lines, _) = detail.content else {
            Issue.record("not a read")
            return
        }
        #expect(lines == nil)
    }

    @Test func openInFilesGoesToTheLineARangedReadBeganOrAnEditFirstChanged() throws {
        let ranged = try single(
            "read", ["path": .string("a.ts"), "offset": .number(40), "limit": .number(2)],
            outcome: .succeeded(output: "x\ny"))
        #expect(ranged.openLine == 40)
        let whole = try single("read", ["path": .string("a.ts")], outcome: .succeeded(output: "x"))
        #expect(whole.openLine == nil)
        let entry = ToolCallSamples.tool(
            "1", at: Sample.ago(minutes: 1), "edit", ["path": .string("a.ts")], outcome: .succeeded(output: nil),
            details: .object(["patch": .string("--- a.ts\n+++ a.ts\n"), "firstChangedLine": .number(17)]))
        let edit = try #require(ToolDetail(entries: [entry], id: "1", session: nil))
        #expect(edit.openLine == 17)
    }

    @Test func aToolsAbsolutePathOpensTheSameFileAsItsRepositoryRelativeOne() throws {
        let session = Sample.session(repos: [Sample.repo(url: "https://github.com/sudoanmol/cloud-swe-e2e")])
        let paths = [
            "/home/user/cloud-swe-e2e/src/x.ts", "cloud-swe-e2e/src/x.ts", "src/x.ts", "./src/x.ts",
        ]
        for path in paths {
            let entry = ToolCallSamples.tool("1", at: Sample.ago(minutes: 1), "write", ["path": .string(path)],
                outcome: .succeeded(output: nil))
            let detail = try #require(ToolDetail(entries: [entry], id: "1", session: session))
            #expect(detail.content.workspacePath == "cloud-swe-e2e/src/x.ts", "\(path)")
        }
    }

    @Test func usesThePatchAnEditCarries() throws {
        let detail = try detail(.edit)
        #expect(
            detail.content == .edit(
                path: ToolDetailSamples.proxyPath, patch: ToolDetailSamples.proxyPatch, added: 4, removed: 1,
                workspacePath: "cloud-swe/server/src/git/proxy.ts"))
        #expect(detail.copyText == ToolDetailSamples.proxyPatch)
    }

    @Test func buildsADiffForAnEditWithoutAPatch() throws {
        let tool = ToolActivity(
            toolCallId: "toolu_1", parentToolCallId: nil, taskId: nil, name: "edit",
            arguments: [
                "path": .string("a.ts"),
                "edits": .array([
                    .object(["oldText": .string("one\ntwo\nthree"), "newText": .string("one\n2\nthree")]),
                    .object(["oldText": .string("last"), "newText": .string("last\nmore\n")]),
                ]),
            ],
            outcome: .pending, structuredOutput: nil, details: nil, nestedCalls: [], images: [])
        let patch = ToolDetailContent.builtPatch(path: "a.ts", tool: tool)
        #expect(
            patch == """
                --- a.ts
                +++ a.ts
                @@ -1,3 +1,3 @@
                 one
                -two
                +2
                 three
                @@ -4,1 +4,2 @@
                 last
                +more

                """)
    }

    @Test func showsAFailedEditsAttemptAndReason() throws {
        let detail = try detail(.failed)
        guard case .edit(_, let patch, let added, let removed, _) = detail.content else {
            Issue.record("not an edit")
            return
        }
        #expect(patch?.hasPrefix("--- server/src/git/proxy.ts\n+++ server/src/git/proxy.ts\n@@ -1,2 +1,5 @@") == true)
        #expect(added == 4)
        #expect(removed == 1)
        #expect(detail.statusLabel == "Failed")
        #expect(detail.note?.hasPrefix("Could not find the exact text") == true)
    }

    @Test func readsAWrittenFile() throws {
        let detail = try detail(.write)
        #expect(
            detail.content == .write(
                path: "server/test/proxy-retry.test.ts", text: ToolDetailSamples.testFile,
                workspacePath: "cloud-swe/server/test/proxy-retry.test.ts"))
    }

    // MARK: Search

    @Test func listsGrepResultsWithTheirFiles() throws {
        let detail = try detail(.grep)
        guard case .search(let query, let results) = detail.content else {
            Issue.record("not a search")
            return
        }
        #expect(query == "retry(")
        #expect(results.count == 4)
        #expect(results.first?.path == "server/src/git/proxy.ts")
        #expect(results.first?.line == 42)
    }

    @Test func listsAFolderWithoutOpeningItsFolders() throws {
        let detail = try single("ls", ["path": .string("src")], outcome: .succeeded(output: "git/\nproxy.ts\n"))
        guard case .search(let query, let results) = detail.content else {
            Issue.record("not a listing")
            return
        }
        #expect(query == "src")
        #expect(detail.sheetTitle == "List")
        #expect(results.map(\.path) == [nil, "src/proxy.ts"])
    }

    // MARK: Web

    @Test func readsWebSearchResults() throws {
        let detail = try detail(.webSearch)
        guard case .webSearch(let query, let results, _) = detail.content else {
            Issue.record("not a web search")
            return
        }
        #expect(query == "GitHub secondary rate limit retry-after")
        #expect(results.count == 3)
        #expect(results.first?.title == "Rate limits for the REST API")
        #expect(results.first?.url.absoluteString == ToolDetailSamples.rateLimitsURL)
        #expect(results.first?.snippet?.contains("retry-after") == true)
    }

    @Test func readsAFetchedPage() throws {
        let detail = try detail(.webFetch)
        #expect(
            detail.content == .webFetch(
                urls: [try #require(URL(string: ToolDetailSamples.rateLimitsURL))], output: ToolDetailSamples.fetchText))
        #expect(detail.content.headline == ToolDetailSamples.rateLimitsURL)
    }

    @Test func dropsAnAddressThatIsNotTheWeb() throws {
        let detail = try single(
            "web_fetch", ["urls": .array([.string("javascript:alert(1)"), .string("https://a.dev")])],
            outcome: .succeeded(output: "page"))
        #expect(detail.content == .webFetch(urls: [try #require(URL(string: "https://a.dev"))], output: "page"))
    }

    // MARK: Scripts

    @Test func readsAScriptItsCallsAndItsResult() throws {
        let detail = try detail(.script)
        #expect(
            detail.content == .script(
                code: ToolDetailSamples.script, calls: ToolDetailSamples.scriptCalls(running: false),
                result: ToolDetailSamples.scriptResult))
        #expect(detail.sheetTitle == "Script")
        #expect(detail.copyText == ToolDetailSamples.script)
    }

    @Test func readsARunningScriptFromTheLiveLayer() throws {
        let detail = try detail(.running)
        #expect(detail.isRunning)
        #expect(detail.status == .running)
        #expect(abs((detail.seconds(at: Sample.now) ?? 0) - 4) < 0.01)
        guard case .script(_, let calls, let result) = detail.content else {
            Issue.record("not a script")
            return
        }
        #expect(calls.count == 3)
        #expect(result == nil)
    }

    @Test func followsALiveCallOnceItIsCommitted() throws {
        let sample = ToolDetailSamples.sample(.running)
        let committed = ToolCallSamples.tool(
            "9", at: Sample.now, "codemode", ["code": .string("1")], outcome: .succeeded(output: "done"))
        guard case .tool(let tool) = committed.body else { return }
        let renamed = Entry(
            id: "9", createdAt: Sample.now,
            body: .tool(
                ToolActivity(
                    toolCallId: "toolu_script", parentToolCallId: nil, taskId: nil, name: tool.name,
                    arguments: tool.arguments, outcome: tool.outcome, structuredOutput: nil, details: nil,
                    nestedCalls: [], images: [])))
        let detail = try #require(
            ToolDetail(
                entries: sample.entries + [renamed], id: sample.entry, session: sample.session))
        #expect(detail.status == .succeeded(code: nil))
        #expect(detail.content == .script(code: "1", calls: [], result: "done"))
    }

    // MARK: Git, environment and unknown tools

    @Test func readsAClone() throws {
        let detail = try detail(.git)
        guard case .fields(let subject, let fields, let output) = detail.content else {
            Issue.record("not a git step")
            return
        }
        #expect(subject == "https://github.com/sudoanmol/bubbles")
        #expect(fields == [.init(label: "Branch", value: "main")])
        #expect(output?.hasPrefix("Cloned https://github.com/sudoanmol/bubbles") == true)
    }

    @Test func neverShowsAVariablesValue() throws {
        let detail = try detail(.environment)
        #expect(
            detail.content == .environment(name: "DATABASE_URL", fields: [.init(label: "Change", value: "Set")]))
        #expect(!detail.copyText.contains(ToolDetailSamples.databaseURL))
        #expect(!String(describing: detail).contains("hunter2"))
    }

    @Test func neverShowsASecretsValueEvenWhenTheArgumentsHoldOne() throws {
        let secret = "sk_live_planted_value"
        for name in ["request_network_secret", "environment", "set_environment_variable"] {
            let detail = try single(
                name,
                [
                    "name": .string("STRIPE_API_KEY"), "value": .string(secret), "hosts": .array([.string("api.stripe.com")]),
                ],
                outcome: .failed(.init(message: "No environment", output: nil)))
            #expect(!String(describing: detail).contains(secret), "\(name)")
            #expect(!detail.copyText.contains(secret), "\(name)")
            #expect(detail.content.headline == "STRIPE_API_KEY")
            #expect(detail.note == "No environment")
        }
        // The planted value is findable when a view does show arguments, so the check above can fail.
        let control = try single("image_resize", ["value": .string(secret)], outcome: .succeeded(output: nil))
        #expect(String(describing: control).contains(secret))
    }

    @Test func showsASecretRequestsNameAndHosts() throws {
        let detail = try single(
            "request_network_secret",
            ["name": .string("STRIPE_API_KEY"), "hosts": .array([.string("api.stripe.com")]), "reason": .string("x")],
            outcome: .succeeded(output: "Your request for STRIPE_API_KEY was sent to the user."))
        #expect(
            detail.content == .environment(
                name: "STRIPE_API_KEY",
                fields: [.init(label: "Hosts", value: "api.stripe.com"), .init(label: "Reason", value: "x")]))
    }

    @Test func showsAnUnknownToolsArgumentsAsJSON() throws {
        let detail = try detail(.unknownTool)
        #expect(detail.sheetTitle == "image_resize")
        #expect(
            detail.content == .other(
                arguments: """
                    {
                      "keepAspect" : true,
                      "path" : "assets/logo.png",
                      "width" : 512
                    }
                    """, output: "Resized assets/logo.png to 512 × 512."))
    }

    @Test func buildsEveryGallerySample() throws {
        for kind in ToolDetailSamples.Kind.allCases {
            _ = try detail(kind)
        }
    }
}

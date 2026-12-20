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

    // MARK: Commands and notes

    @Test func readsCommandStatusTimingAndNotes() throws {
        let standard = try detail(command: .standard)
        #expect(standard.status == .succeeded(code: 0))
        #expect(abs((standard.seconds(at: Sample.now) ?? 0) - 14.2) < 0.01)
        #expect(!standard.isRunning)
        #expect(standard.note == nil)
        #expect(standard.copyText == Sample.testOutput, "Copy takes a command's output")

        let failed = try detail(command: .failed)
        #expect(failed.status == .failed(code: 2, message: "Command exited with code 2"))
        #expect(abs((failed.seconds(at: Sample.now) ?? 0) - 1.6) < 0.01)
        // Command views draw their own output, so a failed command with output suppresses note.
        #expect(failed.note == nil)

        let running = try detail(command: .running)
        #expect(running.status == .running)
        #expect(running.isRunning)
        #expect(abs((running.seconds(at: Sample.now) ?? 0) - 8) < 0.01)
    }

    @Test func noteSuppressesWhenOutputIsDrawnAndAppendsOutputOtherwise() throws {
        // Output-drawing view without output keeps the reason as note.
        let noOutput = try single(
            "bash", ["command": .string("node seed.mjs")],
            outcome: .uncertain(.init(operationId: "op-1", reason: "The sandbox restarted.", output: nil)))
        #expect(noOutput.note == "The sandbox restarted.")
        #expect(noOutput.content == .command(command: "node seed.mjs", cwd: nil, output: nil))

        // Output-drawing view with output suppresses the note to avoid duplication.
        let withOutput = try single(
            "bash", ["command": .string("node seed.mjs")],
            outcome: .failed(.init(message: "Exit 1", output: "stack trace")))
        #expect(withOutput.note == nil)

        // Non-output-drawing view (edit/write/environment) concatenates distinct output below reason, but avoids repeating identical text.
        let editWithExtra = try single(
            "edit", ["path": .string("a.ts")],
            outcome: .failed(.init(message: "Edit failed", output: "detail line")))
        #expect(editWithExtra.note == "Edit failed\ndetail line")

        let editDuplicate = try single(
            "edit", ["path": .string("a.ts")],
            outcome: .failed(.init(message: "Edit failed", output: "Edit failed")))
        #expect(editDuplicate.note == "Edit failed")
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

    @Test func saysWhenTheEntryIsGone() {
        let sample = ToolCallSamples.command(.standard)
        #expect(ToolDetail(entries: sample.entries, id: "missing", session: sample.session) == nil)
        #expect(ToolDetail(entries: sample.entries, id: "call", session: sample.session) == nil)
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
        let images = try detail(sample).images
        #expect(Set(images.map(\.attachmentId)).count == 2, "every image the tool returned is kept, not only the first")
        let ref = try #require(images.first)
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

    @Test func readsRangedAndWholeFileReads() throws {
        let ranged = try detail(.read)
        guard case .read(let path, let text, let lines, let workspace) = ranged.content else {
            Issue.record("not a read")
            return
        }
        #expect(path == ToolDetailSamples.proxyPath)
        #expect(text == ToolDetailSamples.proxyLines)
        #expect(lines == 40...53)
        #expect(workspace == "cloud-swe/server/src/git/proxy.ts")
        #expect(ranged.copyText == ToolDetailSamples.proxyLines, "Copy takes a file's text, not its path")
        #expect(ranged.viewer != nil)

        let image = try detail(command: .imageRead)
        #expect(image.images.count == 1)
        #expect(image.viewer == nil, "a read that returned an image shows the image, not its empty text in the viewer")

        let whole = try single("read", ["path": .string("a.ts")], outcome: .succeeded(output: "x\ny"))
        guard case .read(_, _, let wholeLines, _) = whole.content else {
            Issue.record("not a read")
            return
        }
        #expect(wholeLines == nil)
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

    @Test func usesProvidedEditPatchAndShowsFailedEditAttempt() throws {
        let detail = try detail(.edit)
        #expect(
            detail.content == .edit(
                path: ToolDetailSamples.proxyPath, patch: ToolDetailSamples.proxyPatch, added: 4, removed: 1,
                workspacePath: "cloud-swe/server/src/git/proxy.ts"))
        #expect(detail.copyText == ToolDetailSamples.proxyPatch)

        let failed = try self.detail(.failed)
        guard case .edit(_, let patch, let added, let removed, _) = failed.content else {
            Issue.record("not an edit")
            return
        }
        #expect(patch?.hasPrefix("--- server/src/git/proxy.ts\n+++ server/src/git/proxy.ts\n@@ -1,2 +1,5 @@") == true)
        #expect(added == 4)
        #expect(removed == 1)
        #expect(failed.note != nil)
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

    // MARK: Search and web

    @Test func parsesGrepResultsAndSkipsFolderLinksInLs() throws {
        let grep = try detail(.grep)
        guard case .search(let query, let results) = grep.content else {
            Issue.record("not a search")
            return
        }
        #expect(query == "retry(")
        #expect(results.count == 4)
        #expect(results.first?.path == "server/src/git/proxy.ts")
        #expect(results.first?.line == 42)

        let listing = try single("ls", ["path": .string("src")], outcome: .succeeded(output: "git/\nproxy.ts\n"))
        guard case .search(let lsQuery, let lsResults) = listing.content else {
            Issue.record("not a listing")
            return
        }
        #expect(lsQuery == "src")
        #expect(lsResults.map(\.path) == [nil, "src/proxy.ts"])
    }

    @Test func parsesWebSearchAndDropsNonWebFetchURLs() throws {
        let search = try detail(.webSearch)
        guard case .webSearch(let query, let results, _) = search.content else {
            Issue.record("not a web search")
            return
        }
        #expect(query == "GitHub secondary rate limit retry-after")
        #expect(results.count == 3)
        #expect(results.first?.url.absoluteString == ToolDetailSamples.rateLimitsURL)

        let detail = try single(
            "web_fetch", ["urls": .array([.string("javascript:alert(1)"), .string("https://a.dev")])],
            outcome: .succeeded(output: "page"))
        #expect(detail.content == .webFetch(urls: [try #require(URL(string: "https://a.dev"))], output: "page"))
    }

    // MARK: Live scripts and secrets

    @Test func followsALiveCallFromLiveLayerToCommittedEntry() throws {
        let sample = ToolDetailSamples.sample(.running)
        let live = try detail(sample)
        #expect(live.isRunning)
        #expect(live.status == .running)
        #expect(abs((live.seconds(at: Sample.now) ?? 0) - 4) < 0.01)
        guard case .script(_, let calls, let result) = live.content else {
            Issue.record("not a script")
            return
        }
        #expect(calls.count == 3)
        #expect(result == nil)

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
        #expect(detail.copyText == "1", "Copy takes a script's code, not its result")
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
}

import Foundation
import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

/// Each step's detail, read from the same samples the gallery draws.
struct ToolDetailTests {
    private func detail(_ sample: ToolDetailSample) throws -> ToolDetail {
        try #require(ToolDetail(entries: sample.entries, live: sample.live, id: sample.entry, session: sample.session))
    }

    private func single(
        _ name: String, _ arguments: [String: JSONValue], outcome: ToolOutcome, details: JSONValue? = nil,
        session: Session? = nil
    ) throws -> ToolDetail {
        let entry = Sample.tool(name, arguments: arguments, outcome: outcome, id: "1", details: details)
        return try #require(ToolDetail(entries: [entry], id: "1", session: session))
    }

    // MARK: Commands and notes

    @Test func readsCommandStatusTimingAndNotes() throws {
        let standard = try detail(ToolDetailSamples.command)
        #expect(standard.status == ("Exit 0", "checkmark", .success))
        #expect(abs((standard.seconds(at: Sample.now) ?? 0) - 14.2) < 0.01)
        #expect(!standard.isRunning)
        #expect(standard.note == nil)
        #expect(standard.copyText == Sample.testOutput, "Copy takes a command's output")

        let failed = try detail(ToolDetailSamples.failedCommand)
        #expect(failed.status == ("Exit 2", "xmark", .error))
        #expect(abs((failed.seconds(at: Sample.now) ?? 0) - 1.6) < 0.01)
        // Command views draw their own output, so a failed command with output suppresses note.
        #expect(failed.note == nil)

        let running = try detail(ToolDetailSamples.runningCommand)
        #expect(running.status == ("Running", nil, .neutral))
        #expect(running.isRunning)
        #expect(abs((running.seconds(at: Sample.now) ?? 0) - 8) < 0.01)
    }

    @Test func noteSuppressesWhenOutputIsDrawnAndAppendsOutputOtherwise() throws {
        // Output-drawing view without output keeps the reason as note.
        let noOutput = try single(
            "bash", ["command": .string("node seed.mjs")],
            outcome: .uncertain(.init(operationId: "op-1", reason: "The sandbox restarted.", output: nil)))
        #expect(noOutput.note == "The sandbox restarted.")
        #expect(noOutput.status.word == "Outcome unknown")
        #expect(noOutput.headline == .init(text: "node seed.mjs", style: .shell))
        #expect(noOutput.sections == [.init("Output", .nothing("No output"))])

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
        let sample = ToolDetailSamples.command
        let before = try detail(sample)
        let later = Sample.tool(arguments: ["command": .string("ls")], outcome: .succeeded(output: "a"), id: "later")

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
        let sample = ToolDetailSamples.command
        #expect(ToolDetail(entries: sample.entries, id: "missing", session: sample.session) == nil)
        #expect(ToolDetail(entries: sample.entries, id: "call", session: sample.session) == nil)
    }

    @Test func keepsAnImageAfterTheFirstRead() async throws {
        let sample = ToolDetailSamples.images
        let service = sample.service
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
        let sample = ToolDetailSamples.images
        let ref = try #require(try detail(sample).images.first)
        let large = try #require(ImageDownsamplerTests.png(width: 2576, height: 1800))
        let service = sample.service
        service.update { state in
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
        let ranged = try detail(ToolDetailSamples.read)
        #expect(ranged.headline == .init(text: ToolDetailSamples.proxyPath))
        #expect(
            ranged.viewer
                == .file(path: ToolDetailSamples.proxyPath, text: ToolDetailSamples.proxyLines, label: "Contents"))
        #expect(ranged.tag == .init(text: "Lines 40–53"))
        #expect(ranged.workspacePath == "cloud-swe/server/src/git/proxy.ts")
        #expect(ranged.copyText == ToolDetailSamples.proxyLines, "Copy takes a file's text, not its path")

        let whole = try single("read", ["path": .string("a.ts")], outcome: .succeeded(output: "x\ny"))
        #expect(whole.viewer == .file(path: "a.ts", text: "x\ny", label: "Contents"))
        #expect(whole.tag == nil)
    }

    @Test func openInFilesGoesToTheLineARangedReadBeganOrAnEditFirstChanged() throws {
        let ranged = try single(
            "read", ["path": .string("a.ts"), "offset": .number(40), "limit": .number(2)],
            outcome: .succeeded(output: "x\ny"))
        #expect(ranged.openLine == 40)
        let whole = try single("read", ["path": .string("a.ts")], outcome: .succeeded(output: "x"))
        #expect(whole.openLine == nil)
        let edit = try single(
            "edit", ["path": .string("a.ts")], outcome: .succeeded(output: nil),
            details: .object(["patch": .string("--- a.ts\n+++ a.ts\n"), "firstChangedLine": .number(17)]))
        #expect(edit.openLine == 17)
    }

    @Test func aToolsAbsolutePathOpensTheSameFileAsItsRepositoryRelativeOne() throws {
        let session = Sample.session(repos: [Sample.repo(url: "https://github.com/sudoanmol/cloud-swe-e2e")])
        let paths = [
            "/home/user/cloud-swe-e2e/src/x.ts", "cloud-swe-e2e/src/x.ts", "src/x.ts", "./src/x.ts",
        ]
        for path in paths {
            let detail = try single(
                "write", ["path": .string(path)], outcome: .succeeded(output: nil), session: session)
            #expect(detail.workspacePath == "cloud-swe-e2e/src/x.ts", "\(path)")
        }
    }

    @Test func usesProvidedEditPatchAndShowsFailedEditAttempt() throws {
        let detail = try detail(ToolDetailSamples.edit)
        #expect(detail.headline == .init(text: ToolDetailSamples.proxyPath))
        #expect(
            detail.viewer
                == .diff(
                    CodeDiffFile(
                        path: ToolDetailSamples.proxyPath, added: 4, removed: 1, patch: ToolDetailSamples.proxyPatch)))
        #expect(detail.workspacePath == "cloud-swe/server/src/git/proxy.ts")
        #expect(detail.copyText == ToolDetailSamples.proxyPatch)

        let failed = try self.detail(ToolDetailSamples.failedEdit)
        guard case .diff(let file) = failed.viewer else {
            Issue.record("not an edit")
            return
        }
        #expect(
            file.patch?.hasPrefix("--- server/src/git/proxy.ts\n+++ server/src/git/proxy.ts\n@@ -1,2 +1,5 @@") == true)
        #expect(file.added == 4)
        #expect(file.removed == 1)
        #expect(failed.note != nil)
    }

    @Test func buildsADiffForAnEditWithoutAPatch() throws {
        let tool = Sample.toolActivity(
            "edit",
            arguments: [
                "path": .string("a.ts"),
                "edits": .array([
                    .object(["oldText": .string("one\ntwo\nthree"), "newText": .string("one\n2\nthree")]),
                    .object(["oldText": .string("last"), "newText": .string("last\nmore\n")]),
                ]),
            ],
            outcome: .pending)
        let patch = ToolReading.builtPatch(path: "a.ts", tool: tool)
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
        let grep = try detail(ToolDetailSamples.grep)
        guard case .matches(let results) = grep.sections.first?.body else {
            Issue.record("not a search")
            return
        }
        #expect(grep.headline == .init(text: "retry("))
        #expect(grep.tag == .init(text: "4 results"))
        #expect(results.count == 4)
        #expect(results.first?.path == "cloud-swe/server/src/git/proxy.ts")
        #expect(results.first?.line == 42)

        let listing = try single("ls", ["path": .string("src")], outcome: .succeeded(output: "git/\nproxy.ts\n"))
        #expect(listing.title == "List")
        #expect(listing.headline == .init(text: "src"))
        #expect(
            listing.sections == [
                .init("Results", .matches([.init(text: "git/", path: nil), .init(text: "proxy.ts", path: "src/proxy.ts")]))
            ])
    }

    @Test func parsesWebSearchAndDropsNonWebFetchURLs() throws {
        let search = try detail(ToolDetailSamples.webSearch)
        guard case .links(let results) = search.sections.first?.body else {
            Issue.record("not a web search")
            return
        }
        #expect(search.headline == .init(text: "GitHub secondary rate limit retry-after", style: .prose))
        #expect(results.count == 3)
        #expect(results.first?.url.absoluteString == ToolDetailSamples.rateLimitsURL)

        let detail = try single(
            "web_fetch", ["urls": .array([.string("javascript:alert(1)"), .string("https://a.dev")])],
            outcome: .succeeded(output: "page"))
        let page = try #require(URL(string: "https://a.dev"))
        #expect(detail.headline == .init(text: "https://a.dev", style: .link(page)))
        #expect(detail.sections == [.init("Text", .prose("page"))])
    }

    // MARK: Live scripts and secrets

    @Test func followsALiveCallFromLiveLayerToCommittedEntry() throws {
        let sample = ToolDetailSamples.runningScript
        let live = try detail(sample)
        #expect(live.isRunning)
        #expect(live.status == ("Running", nil, .neutral))
        #expect(abs((live.seconds(at: Sample.now) ?? 0) - 4) < 0.01)
        #expect(live.sections.map(\.label) == ["Script", "Calls", "Result"])
        #expect(live.sections[1].body == .calls(sample.tool.nestedCalls))
        #expect(sample.tool.nestedCalls.count == 3)
        #expect(live.sections[2].body == .nothing("Not finished"))

        let done = Sample.toolActivity(
            "execute", arguments: ["code": .string("1")], outcome: .succeeded(output: "done"), callID: sample.tool.id)
        let committed = Entry(id: "9", createdAt: Sample.now, body: .tool(done))
        let detail = try #require(
            ToolDetail(entries: sample.entries + [committed], id: sample.entry, session: sample.session))
        #expect(detail.status == ("Passed", "checkmark", .success))
        #expect(detail.sections == [.init("Script", .code("1")), .init("Result", .code("done"))])
        #expect(detail.copyText == "1", "Copy takes a script's code, not its result")
    }

    @Test func aSubagentsAnswerIsShownWithoutTheWordsForTheAgent() throws {
        let arguments: [String: JSONValue] = ["title": .string("Count"), "task": .string("Count the **files**.")]
        func sections(_ output: String) throws -> [ToolDetail.Section] {
            try single("delegate_task", arguments, outcome: .succeeded(output: output)).sections
        }
        let head = "[Report of your subagent 0505440c-3aed-411b-b0eb-3843d01708f9 (\"Count\")]\n\n"
        let done = try sections(head + "State: done\n\nIts last message:\nThere are **12**.")
        #expect(done.map(\.body) == [.markdown("Count the **files**."), .markdown("There are **12**.")])
        #expect(try sections(head + "State: failed: No key").last?.body == .markdown("State: failed: No key"))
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
            #expect(detail.headline?.text == "STRIPE_API_KEY")
            #expect(detail.note == "No environment")
        }
        // The planted value is findable when a view does show arguments, so the check above can fail.
        let control = try single("image_resize", ["value": .string(secret)], outcome: .succeeded(output: nil))
        #expect(String(describing: control).contains(secret))
    }

    // MARK: On screen

    @Test(arguments: [
        ("bash", "No output"), ("grep", "No results"), ("web_search", "No results"), ("write", "No content"),
        ("deploy", "None"),
    ])
    func aStepWithNothingToShowSaysSo(tool: String, words: String) async throws {
        let detail = try single(tool, [:], outcome: .succeeded(output: nil))
        let sections = VStack {
            ForEach(detail.sections, id: \.label) { ToolDetailSection(section: $0, openFile: { _, _ in }) }
        }
        try await OnScreen(sections).find(words)
    }

    @Test func copyTakesTheStepsContentAndShowsACheckmarkForAMoment() async throws {
        let sample = ToolDetailSamples.command
        let store = ConversationStore(snapshot: sample.snapshot)
        let screen = OnScreen(
            ToolDetailScreen(store: store, entryID: sample.entry, service: SampleService(), clock: { Sample.now })
                .environment(Navigator()))
        try await screen.press("Copy")
        #expect(UIPasteboard.general.string == Sample.testOutput)
        try await screen.find("Copied")
        try await screen.find("Copy")
    }
}

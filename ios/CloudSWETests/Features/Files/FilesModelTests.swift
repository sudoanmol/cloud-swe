import Foundation
import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct FilesModelTests {
    private let service = SampleService(.chats)
    private let pause = SampleGate()
    private let session = SampleState.retryChat.id

    private func makeModel(path: String? = "cloud-swe", text: String = "") -> FilesModel {
        let pause = pause
        return FilesModel(
            service: service, session: session, path: path, text: text, sleep: { _ in try await pause.pass() })
    }

    @Test func aFolderIsReadOnceOnOpenAndAgainOnlyWhenAsked() async {
        let model = makeModel()
        await model.open()
        await model.open()
        #expect(service.calls(to: .files) == [.files(session, path: "cloud-swe")])
        #expect(model.folder.value?.entries.map(\.name) == ["server", "protocol", "docs", "package.json", "README.md"])
        await model.refresh()
        #expect(service.calls(to: .files).count == 2)
    }

    @Test func aFailedRefreshKeepsTheRows() async {
        let model = makeModel()
        await model.open()
        service.onNext(.files, .fail(.noAnswer))
        await model.refresh()
        #expect(model.folder.value != nil)
        #expect(model.folder.failure == .noAnswer)
        #expect(model.folder.state(workspace: .running) == nil)
    }

    @Test func nothingIsSearchedUntilTypingPausesAndQueryIsBounded() async {
        let bounded = makeModel(text: String(repeating: "x", count: 500))
        #expect(bounded.query.count == FileLimits.query)
        bounded.text = "  \n "
        #expect(!bounded.isSearching)

        let model = makeModel(text: " ts ")
        let run = Task { await model.queryChanged() }
        await pause.arrived()
        #expect(service.calls(to: .searchFiles).isEmpty)
        pause.release()
        await run.value
        #expect(service.calls(to: .searchFiles) == [.searchFiles(session, "ts")])
        #expect(model.search?.value?.matches.map(\.name) == ["env.ts", "proxy.ts", "remote.ts"])
    }

    @Test func comingBackToAnAnsweredSearchSendsNothing() async {
        let model = makeModel(text: "ts")
        pause.release()
        await model.queryChanged()
        await model.queryChanged()
        #expect(service.calls(to: .searchFiles).count == 1)
    }

    @Test func pullToRefreshReadsWhatIsShowing() async {
        let model = makeModel(text: "ts")
        pause.release()
        await model.queryChanged()
        await model.refresh()
        #expect(service.calls(to: .searchFiles).count == 2)
        #expect(service.calls(to: .files).isEmpty)
        model.text = ""
        await model.queryChanged()
        #expect(model.search == nil)
        await model.refresh()
        #expect(service.calls(to: .files).count == 1)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SandboxReadTests {
    @Test func aFirstReadOfASleepingSandboxIsWakingIt() async {
        let service = SampleService(.chats)
        let gate = service.holdNext(.files)
        let read = SandboxRead { try await service.files(in: SampleState.retryChat.id, path: "") }
        let run = Task { await read.load() }
        await gate.arrived()
        #expect(read.state(workspace: .stopped) == .loading(waking: true))
        #expect(read.state(workspace: .running) == .loading(waking: false))
        #expect(read.state(workspace: nil) == .loading(waking: false))
        gate.release()
        await run.value
        #expect(read.value != nil)
        #expect(read.state(workspace: .stopped) == nil)
    }

    @Test func theSandboxFailuresAreToldApart() {
        #expect(SandboxFailure(.refusal(.sandboxDeleted)) == .deleted)
        for code in [
            ApiErrorCode.sandboxLimitReached, .sandboxNoMemory, .sandboxNoMachine, .sandboxNoStarts, .sandboxTooMany,
        ] {
            #expect(SandboxFailure(.refusal(code)) == .limit, "\(code)")
        }
        #expect(SandboxFailure(.refusal(.sandboxUnreachable)) == .unreachable)
        for code in [ApiErrorCode.pathNotFound, .repoNotFound, .refNotFound] {
            #expect(SandboxFailure(.refusal(code)) == .notFound, "\(code)")
        }
        #expect(SandboxFailure(.noAnswer) == .other)
    }

    @Test func aFailedFirstReadShowsTheFailureUntilTheNextReadStarts() async {
        let service = SampleService(.chats)
        service.onNext(.fileContent, .fail(.refusal(.sandboxUnreachable)))
        let read = SandboxRead {
            try await service.fileContent(in: SampleState.retryChat.id, path: "cloud-swe/server/src/git/proxy.ts")
        }
        await read.load()
        #expect(read.state(workspace: .running) == .failed(.refusal(.sandboxUnreachable)))
        await read.load()
        guard case .text = read.value?.kind, read.state(workspace: .running) == nil else {
            return #expect(Bool(false), "the retry loads the text")
        }
    }

    @Test func theServersWordsAreShownAndTheAppHasItsOwnForTheRest() {
        let refused = ServiceError.api(code: Open(.pathNotFound), message: "Not in the sandbox.", status: 404)
        #expect(refused.sentence == "Not in the sandbox.")
        #expect(ServiceError.signedOut.sentence == "You're signed out. Sign in again.")
        #expect(ServiceError.noAnswer.sentence == "No connection. Check your network and try again.")
        #expect(
            ServiceError.badAnswer(status: 502).sentence
                == "The server sent an answer the app couldn't read. Try again.")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct FilesOnScreenTests {
    private let session = SampleState.retryChat.id

    private func search(_ entries: [FileEntry], query: String) -> OnScreen {
        var state = SampleState.chats
        state.directories = ["": Sample.directory("", entries: entries)]
        let screen = FilesScreen(
            service: SampleService(state), session: session, path: nil, workspace: .running, query: query)
        return OnScreen(screen.environment(Navigator()))
    }

    @Test func aSearchNamesEachFilesFolderAndSaysWhenItIsCutShort() async throws {
        let few = search([Sample.file("server/src/git/proxy.ts")], query: "proxy")
        try await few.find("File, proxy.ts, in server/src/git")

        let cut = search((0...FileLimits.matches).map { Sample.file("proxy-\($0).ts") }, query: "proxy")
        try await cut.wait("the first match") { cut.labels.contains { $0.hasPrefix("File, proxy-") } }
        try await cut.wait("the note at the end") {
            cut.scrollToEnd()
            return cut.labels.contains("Showing the first 200 matches.")
        }
    }

    private func file(_ content: FileContent) -> OnScreen {
        var state = SampleState.chats
        state.files[content.path] = content
        return OnScreen(
            FileViewScreen(
                service: SampleService(state), session: session, path: content.path, workspace: .running))
    }

    @Test func aFileOfAKindTheAppDoesNotKnowSaysSo() async throws {
        let json = #"{"kind":"pipe","path":"agent.fifo","size":0}"#
        let content = try JSONDecoder.cloudSWE.decode(FileContent.self, from: Data(json.utf8))
        try await file(content).find("This file can't be shown here")
    }

    @Test func copyPathSaysSoForAMoment() async throws {
        let screen = file(Sample.fileContent())
        try await screen.press("Copy path")
        #expect(UIPasteboard.general.string == "cloud-swe/server/src/git/proxy.ts")
        try await screen.find("Copied")
        try await screen.find("Copy path")
    }

    /// Up to a megabyte: Wrap and Copy path redraw the screen from the payload the read made.
    @Test func aFileIsEncodedOnceWhenItIsRead() async {
        var shown: ShownFile?
        let encoded = await payloadsEncoded { shown = await ShownFile(Sample.fileContent(), highlight: 42...46) }
        #expect(encoded == 1)
        #expect(shown?.payload?.contains("\"highlight\":[42,46]") == true)
    }
}

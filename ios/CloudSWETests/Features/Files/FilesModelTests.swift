import Foundation
import Testing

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
        #expect(service.calls(to: .files) == [.files(session, FilePathQuery(path: "cloud-swe"))])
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
        guard case .loaded = model.folder.phase(workspace: .running) else { return #expect(Bool(false), "rows stay") }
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
        #expect(service.calls(to: .searchFiles) == [.searchFiles(session, FileSearchQuery(query: "ts"))])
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
        let read = SandboxRead { try await service.files(in: SampleState.retryChat.id, FilePathQuery()) }
        let run = Task { await read.load() }
        await gate.arrived()
        guard case .loading(waking: true) = read.phase(workspace: .stopped) else {
            return #expect(Bool(false), "waking")
        }
        guard case .loading(waking: false) = read.phase(workspace: .running) else {
            return #expect(Bool(false), "plain loading")
        }
        guard case .loading(waking: false) = read.phase(workspace: nil) else {
            return #expect(Bool(false), "unknown state")
        }
        gate.release()
        await run.value
        guard case .loaded = read.phase(workspace: .stopped) else { return #expect(Bool(false), "loaded") }
    }

    @Test func theSandboxFailuresAreToldApart() {
        guard case .deleted = SandboxFailure(.refusal(.sandboxDeleted)) else { return #expect(Bool(false)) }
        guard case .limit = SandboxFailure(.refusal(.sandboxLimitReached)) else { return #expect(Bool(false)) }
        guard case .unreachable = SandboxFailure(.refusal(.sandboxUnreachable)) else { return #expect(Bool(false)) }
        for code in [ApiErrorCode.pathNotFound, .repoNotFound, .refNotFound] {
            guard case .notFound = SandboxFailure(.refusal(code)) else { return #expect(Bool(false), "\(code)") }
        }
        guard case .other = SandboxFailure(.noAnswer) else { return #expect(Bool(false)) }
    }

    @Test func aFailedFirstReadShowsTheFailureUntilTheNextReadStarts() async {
        let service = SampleService(.chats)
        service.onNext(.fileContent, .fail(.refusal(.sandboxUnreachable)))
        let read = SandboxRead {
            try await service.fileContent(in: SampleState.retryChat.id, FilePathQuery(path: "cloud-swe/server/src/git/proxy.ts"))
        }
        await read.load()
        guard case .failed(.unreachable) = read.phase(workspace: .running) else { return #expect(Bool(false), "failed") }
        await read.load()
        guard case .loaded(let file) = read.phase(workspace: .running), case .text = file.kind else {
            return #expect(Bool(false), "the retry loads the text")
        }
    }
}

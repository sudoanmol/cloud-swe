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

    @Test func noPathIsTheWorkspaceRoot() async {
        let model = makeModel(path: nil)
        await model.open()
        #expect(service.calls(to: .files) == [.files(session, FilePathQuery(path: ""))])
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

    @Test func nothingIsSearchedUntilTypingPauses() async {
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

    @Test func theQueryIsTrimmedAndCut() {
        let model = makeModel(text: String(repeating: "x", count: 500))
        #expect(model.query.count == FileLimits.query)
        model.text = "  \n "
        #expect(!model.isSearching)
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
        let deleted = ServiceError.refusal(.sandboxDeleted)
        #expect(SandboxFailure(deleted) == .deleted(message: deleted.readMessage))
        let limit = ServiceError.refusal(.sandboxLimitReached)
        #expect(SandboxFailure(limit) == .limit(message: limit.readMessage))
        let unreachable = ServiceError.refusal(.sandboxUnreachable)
        #expect(SandboxFailure(unreachable) == .unreachable(message: unreachable.readMessage))
        for code in [ApiErrorCode.pathNotFound, .repoNotFound, .refNotFound] {
            let missing = ServiceError.refusal(code)
            #expect(SandboxFailure(missing) == .notFound(message: missing.readMessage), "\(code)")
        }
        #expect(SandboxFailure(.noAnswer) == .other(message: "No connection. Check your network and try again."))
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

struct FileTextTests {
    @Test func pathsSplitIntoFolderAndName() {
        #expect(FilePaths.folder(of: "server/src/git/proxy.ts") == "server/src/git")
        #expect(FilePaths.name(of: "server/src/git/proxy.ts") == "proxy.ts")
        #expect(FilePaths.folder(of: "README.md") == "")
        #expect(FilePaths.name(of: "README.md") == "README.md")
    }

    @Test func theLinesChipNamesTheRange() {
        #expect(FileViewText.linesChip(42...46) == "Lines 42–46 · from the chat")
        #expect(FileViewText.linesChip(42...42) == "Line 42 · from the chat")
    }

    @Test func sizesAreInTheUnitsOfTheLimit() {
        #expect(FileViewText.size(214 * 1024) == "214 KB")
        #expect(
            FileViewText.tooLarge(size: 38 * 1_048_576, limit: FileLimits.textBytes)
                == "38 MB. The app shows text files up to 1 MB.")
    }
}

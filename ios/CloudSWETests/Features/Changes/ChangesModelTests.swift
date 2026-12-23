import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChangesModelTests {
    private let session = Sample.session()

    private func makeService(changes: Changes = Sample.changes()) -> SampleService {
        var state = SampleState.chats
        state.store(session)
        state.changes = changes
        state.refs = Sample.gitRefs()
        return SampleService(state)
    }

    private func makeModel(_ service: SampleService, session: Session? = nil) -> ChangesModel {
        ChangesModel(session: session ?? self.session, service: service)
    }

    /// The queries of the reads of changes, oldest first.
    private func changeQueries(_ service: SampleService) -> [ChangesQuery] {
        service.calls.compactMap { call in
            if case .changes(_, let query) = call { query } else { nil }
        }
    }

    /// The repositories whose refs were read, oldest first; nil is the base repository.
    private func refRepos(_ service: SampleService) -> [String?] {
        service.calls.compactMap { call in
            if case .gitRefs(_, let repo) = call { repo } else { nil }
        }
    }

    @Test func opensWithOneReadOfEachAndReadsNothingOnComingBack() async {
        let service = makeService()
        let model = makeModel(service)

        await model.loadMissing()
        await model.loadMissing()

        #expect(model.changes.value?.changes.files.count == 3)
        #expect(model.refs.value?.head.branch == "retry-429")
        #expect(changeQueries(service) == [ChangesQuery()])
        #expect(refRepos(service) == [nil])
    }

    @Test func aFailedFirstReadCanBeTriedAgain() async {
        let service = makeService()
        service.onNext(.changes, .fail(.refusal(.sandboxLimitReached)))
        let model = makeModel(service)

        await model.loadMissing()
        #expect(model.changes.state() == .failed(.refusal(.sandboxLimitReached)))

        await model.refresh()
        #expect(model.changes.value != nil)
    }

    @Test func pullingToRefreshKeepsTheDiffUntilTheAnswerComes() async {
        let service = makeService()
        let model = makeModel(service)
        await model.loadMissing()
        let gate = service.holdNext(.changes)
        service.update { $0.changes = ChangesSamples.cutShort }

        let refresh = Task { await model.refresh() }
        await gate.arrived()
        #expect(model.changes.value?.changes.truncated == false)

        gate.release()
        await refresh.value
        #expect(model.changes.value?.changes.truncated == true)
    }

    @Test func aFailedRefreshKeepsTheDiffAndSaysSoUntilOneWorks() async {
        let service = makeService()
        let model = makeModel(service)
        await model.loadMissing()
        let shown = model.changes.value?.changes
        service.onNext(.changes, .fail(.noAnswer))

        await model.refresh()
        #expect(model.changes.value?.changes == shown)
        #expect(model.changes.failure == .noAnswer)

        await model.refresh()
        #expect(model.changes.failure == nil)
    }

    @Test func anotherComparisonReadsChangesOnlyAndSameScopeIsNoOp() async {
        let service = makeService()
        let model = makeModel(service)
        await model.loadMissing()
        model.collapsed = ["server/src/git/proxy.ts"]

        model.compare(.branch())
        #expect(model.changes.value != nil)

        model.compare(.uncommitted)
        #expect(model.changes.state() == .loading(waking: false))
        #expect(model.collapsed.isEmpty)
        await model.loadMissing()

        #expect(changeQueries(service).map(\.scope) == [.branch(), .uncommitted])
        #expect(refRepos(service).count == 1)
        #expect(model.changes.value?.changes.scope.known == .uncommitted)
    }

    @Test func anAnswerForAnEarlierChoiceIsDropped() async {
        let service = makeService()
        let model = makeModel(service)
        let gate = service.holdNext(.changes)

        let first = Task { await model.loadMissing() }
        await gate.arrived()
        model.compare(.uncommitted)
        gate.release()
        await first.value

        #expect(model.changes.state() == .loading(waking: false))
    }

    @Test func aCancelledReadIsReadAgain() async {
        let service = makeService()
        let model = makeModel(service)
        let gate = service.holdNext(.changes)

        let first = Task { await model.loadMissing() }
        await gate.arrived()
        first.cancel()
        await first.value
        #expect(model.changes.state() == .loading(waking: false))

        await model.loadMissing()
        #expect(model.changes.value != nil)
    }

    @Test func anotherRepositoryIsReadWithItsOwnBranches() async {
        let service = makeService()
        let repos = [Sample.repo(), ChangesSamples.secondRepo]
        let model = makeModel(service, session: Sample.session(repos: repos))
        await model.loadMissing()
        model.compare(.uncommitted)

        model.show(repo: "bubbles")
        #expect(model.query == ChangesQuery(repo: "bubbles"))
        #expect(model.refs.state() == .loading(waking: false))
        await model.loadMissing()

        #expect(changeQueries(service).last == ChangesQuery(repo: "bubbles"))
        #expect(refRepos(service).last == "bubbles")
    }

    @Test func aStaleRefsAnswerForAnEarlierRepoIsDropped() async {
        let service = makeService()
        let repos = [Sample.repo(), ChangesSamples.secondRepo]
        let model = makeModel(service, session: Sample.session(repos: repos))
        let gate = service.holdNext(.gitRefs)

        let first = Task { await model.loadMissing() }
        await gate.arrived()
        model.show(repo: "bubbles")
        gate.release()
        await first.value

        #expect(model.refs.state() == .loading(waking: false))
    }

    @Test func aSessionWithoutABaseRepositoryReadsItsFirst() {
        let session = Sample.session(repos: [Sample.repo(url: ChangesSamples.secondRepo.url, base: false)])

        #expect(makeModel(makeService(), session: session).query.repo == "bubbles")
        #expect(makeModel(makeService()).query.repo == nil)
    }

    @Test func branchesThatFailToLoadCanBeAskedForAgain() async {
        let service = makeService()
        service.onNext(.gitRefs, .fail(.refusal(.sandboxUnreachable)))
        let model = makeModel(service)
        await model.loadMissing()
        #expect(model.changes.value != nil)
        #expect(model.refs.state() == .failed(.refusal(.sandboxUnreachable)))

        await model.refs.load()

        #expect(model.refs.value != nil)
        #expect(changeQueries(service).count == 1)
    }

    @Test func collapseAllFoldsOnlyFilesWithLines() async {
        let model = makeModel(makeService(changes: ChangesSamples.cutShort))
        await model.loadMissing()
        #expect(model.canFold)
        #expect(!model.isAllFolded)

        model.toggleAll()
        #expect(model.collapsed == ["server/src/git/proxy.ts"])
        #expect(model.isAllFolded)

        model.toggleAll()
        #expect(model.collapsed.isEmpty)

        let binary = Sample.fileChange("logo.png", status: .added, added: nil, removed: nil, patch: nil)
        let binaryOnly = makeModel(makeService(changes: Sample.changes(files: [binary])))
        await binaryOnly.loadMissing()
        #expect(!binaryOnly.canFold)
        #expect(!binaryOnly.isAllFolded)
    }

    /// The diff, up to 2 MB, is encoded once per answer. A fold, "Collapse all" and reading what the screen draws
    /// encode nothing.
    @Test func anAnswerIsEncodedOnceAndFoldingEncodesNothing() async {
        let model = makeModel(makeService(changes: ChangesSamples.cutShort))

        let onRead = await payloadsEncoded { await model.loadMissing() }
        #expect(onRead == 1)

        let onFold = await payloadsEncoded {
            model.collapsed = ["server/src/git/proxy.ts"]
            model.toggleAll()
            model.toggleAll()
            _ = (model.changes.value?.payload, model.canFold, model.isAllFolded)
        }
        #expect(onFold == 0)
    }

    /// The viewer gets each file as the server sent it.
    @Test func theViewerGetsEverythingAboutAFile() async throws {
        let file = Sample.fileChange(
            "docs/a.ts", status: .added, added: 4, removed: 1, patch: "patch", patchTruncated: true)
        let model = makeModel(makeService(changes: Sample.changes(files: [file])))
        await model.loadMissing()

        let json = try #require(model.changes.value?.payload)
        let payload = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        let sent = try #require((payload["files"] as? [[String: Any]])?.first)
        #expect(sent["path"] as? String == "docs/a.ts")
        #expect(sent["added"] as? Int == 4)
        #expect(sent["removed"] as? Int == 1)
        #expect(sent["binary"] as? Bool == false)
        #expect(sent["patch"] as? String == "patch")
        #expect(sent["patchTruncated"] as? Bool == true)
    }
}

import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChangesModelTests {
    private let sessionID = SampleState.retryChat.id

    private func makeService(
        changes: Changes? = nil,
        refs: GitRefs? = Sample.gitRefs()
    ) -> SampleService {
        var state = SampleState.chats
        state.changes = changes ?? Self.threeFileChanges
        state.refs = refs
        return SampleService(state)
    }

    private static var threeFileChanges: Changes {
        Changes(
            repo: "cloud-swe",
            scope: Open(.branch),
            base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42",
            files: [
                Sample.fileChange("server/src/git/proxy.ts", added: 38, removed: 6, patch: CodeViewerSamples.proxyPatch),
                Sample.fileChange("server/test/proxy.test.ts", status: .added, added: 44, removed: 0, patch: CodeViewerSamples.testPatch),
                FileChange(
                    path: "docs/architecture.png", oldPath: nil, status: Open(.added),
                    added: nil, removed: nil, binary: true, patch: nil, patchTruncated: false
                ),
            ],
            totals: .init(files: 3, added: 82, removed: 6),
            truncated: false
        )
    }

    @Test func loadIfNeededFetchesOnceAndLoadsRefs() async throws {
        let service = makeService()
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)

        await model.loadIfNeeded()
        await model.loadIfNeeded()

        #expect(service.calls(to: .changes).count == 1)
        #expect(service.calls(to: .gitRefs).count == 1)
        let loaded = try #require(model.state.value)
        #expect(loaded.files.count == 3)
        #expect(model.refs?.head.branch == "retry-429")
        #expect(model.comparisonLabel == .range(from: "retry-429", to: "origin/main"))
    }

    @Test func wakingIsTrueOnlyWhileSleepingSandboxReadIsInFlight() async {
        let service = makeService()
        let gate = service.holdNext(.changes)
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .stopped)

        #expect(model.isWaking)
        #expect(!model.canOpenCompare)

        let task = Task { await model.loadIfNeeded() }
        await Task.yield()
        #expect(model.isWaking)

        gate.release()
        await task.value

        #expect(!model.isWaking)
        #expect(model.canOpenCompare)
        #expect(model.state.value != nil)
    }

    @Test func runningSandboxShowsRegularLoadingNotWaking() {
        let service = makeService()
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)
        #expect(!model.isWaking)
    }

    @Test func sandboxDeletedSkipsRefsAndBlocksCompare() async {
        let service = makeService()
        service.onEvery(.changes, .fail(.refusal(.sandboxDeleted)))
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .deleted)

        await model.loadIfNeeded()

        #expect(service.calls(to: .changes).count == 1)
        #expect(service.calls(to: .gitRefs).isEmpty)
        if case .failed(let error) = model.state {
            #expect(error.code == .sandboxDeleted)
        } else {
            Issue.record("Expected sandboxDeleted failure")
        }
        #expect(!model.canOpenCompare)
    }

    @Test func sandboxLimitCanRecoverOnRetry() async {
        let service = makeService()
        service.onNext(.changes, .fail(.refusal(.sandboxLimitReached)))
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .stopped)

        await model.loadIfNeeded()
        if case .failed(let error) = model.state {
            #expect(error.code == .sandboxLimitReached)
        } else {
            Issue.record("Expected sandboxLimitReached failure")
        }

        await model.refresh()
        #expect(model.state.value != nil)
        #expect(model.refs != nil)
    }

    @Test func collapseAllOnlyTogglesFoldableFiles() async {
        let service = makeService()
        let model = ChangesModel(
            sessionID: sessionID,
            service: service,
            workspaceState: .running,
            initialCollapsed: ["server/test/proxy.test.ts", "docs/architecture.png"]
        )

        await model.loadIfNeeded()

        #expect(model.foldablePaths == ["server/src/git/proxy.ts", "server/test/proxy.test.ts"])
        #expect(model.collapsedPaths == ["server/test/proxy.test.ts"])
        #expect(!model.areAllCollapsed)

        model.toggleCollapseAll()
        #expect(model.collapsedPaths == ["server/src/git/proxy.ts", "server/test/proxy.test.ts"])
        #expect(model.areAllCollapsed)

        model.toggleCollapseAll()
        #expect(model.collapsedPaths.isEmpty)
        #expect(!model.areAllCollapsed)
    }

    @Test func selectingEquivalentScopeMakesNoExtraRead() async {
        let service = makeService()
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)
        await model.loadIfNeeded()

        model.selectScope(.branch(base: "origin/main"))
        await Task.yield()

        #expect(service.calls(to: .changes).count == 1)
    }

    @Test func selectingNewScopeFetchesChangesWithoutRefetchingRefs() async {
        let service = makeService()
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)
        await model.loadIfNeeded()

        model.selectScope(.uncommitted)
        while model.state == .loading {
            await Task.yield()
        }

        #expect(service.calls(to: .changes).count == 2)
        #expect(service.calls(to: .gitRefs).count == 1)
        #expect(model.scope == .uncommitted)
        #expect(model.state.value?.scope.known == .uncommitted)
    }

    @Test func truncatedChangesExposesFooter() async {
        let truncated = Changes(
            repo: "cloud-swe",
            scope: Open(.branch),
            base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42",
            files: [Sample.fileChange("a.ts", patch: nil)],
            totals: .init(files: 1_000, added: 24_310, removed: 9_877),
            truncated: true
        )
        let service = makeService(changes: truncated)
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)

        await model.loadIfNeeded()

        #expect(model.footer == "Showing the first 1,000 changed files.")
        #expect(!model.canToggleCollapseAll)
    }

    @Test func refsFailureKeepsLoadedChangesAndCanRetry() async {
        let service = makeService()
        service.onNext(.gitRefs, .fail(.refusal(.sandboxUnreachable)))
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)

        await model.loadIfNeeded()

        #expect(model.state.value != nil)
        #expect(model.refs == nil)
        #expect(model.refsError?.code == .sandboxUnreachable)

        await model.reloadRefs()
        #expect(model.refs != nil)
        #expect(model.refsError == nil)
    }

    @Test func showsRepoChipOnlyWhenSessionHasMultipleRepos() {
        let service = makeService()
        let single = ChangesModel(
            sessionID: sessionID, service: service, repos: [Sample.repo(url: "https://github.com/sudoanmol/cloud-swe")]
        )
        let multi = ChangesModel(
            sessionID: sessionID,
            service: service,
            repos: [
                Sample.repo(url: "https://github.com/sudoanmol/cloud-swe", base: true),
                Sample.repo(url: "https://github.com/sudoanmol/bubbles", base: false),
            ]
        )

        #expect(!single.showsRepoChip)
        #expect(multi.showsRepoChip)
        #expect(multi.activeRepo?.path == "cloud-swe")
    }

    @Test func selectingAnotherRepoResetsScopeAndReloadsRefs() async {
        let service = makeService()
        let repos = [
            Sample.repo(url: "https://github.com/sudoanmol/cloud-swe", base: true),
            Sample.repo(url: "https://github.com/sudoanmol/bubbles", base: false),
        ]
        let model = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running, repos: repos)
        await model.loadIfNeeded()

        model.selectScope(.uncommitted)
        while model.state == .loading {
            await Task.yield()
        }
        #expect(model.scope == .uncommitted)

        // Switching to the non-base repo resets scope to branch and queries the new repo.
        model.selectRepo("bubbles")
        while model.state == .loading {
            await Task.yield()
        }

        #expect(model.selectedRepo == "bubbles")
        #expect(model.scope == .branch())
        #expect(model.refs == nil)
        #expect(model.activeRepo?.path == "bubbles")
    }

    @Test func modelDeallocatesCleanlyWhenInFlightFetchIsCancelled() async {
        let service = makeService()
        let gate = service.holdNext(.changes)
        var model: ChangesModel? = ChangesModel(sessionID: sessionID, service: service, workspaceState: .running)
        weak let weakModel = model

        model?.selectScope(.uncommitted)
        await Task.yield()
        model = nil
        gate.release()
        await Task.yield()

        #expect(weakModel == nil)
    }
}

import SwiftUI
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChangesOnScreenTests {
    private let session = Sample.session()

    private func model(refs: GitRefs = Sample.gitRefs(), changes: Changes = Sample.changes()) async -> ChangesModel {
        var state = SampleState.chats
        state.store(session)
        state.changes = changes
        state.refs = refs
        let model = ChangesModel(session: session, service: SampleService(state))
        await model.loadMissing()
        return model
    }

    private func sheet(_ model: ChangesModel, page: CompareSheet.Page = .comparisons) -> OnScreen {
        OnScreen(CompareSheet(model: model, repo: session.repos.first, page: page))
    }

    private func isChosen(_ label: String, on screen: OnScreen) async throws -> Bool {
        try await screen.find(label).accessibilityTraits.contains(.selected)
    }

    @Test func aComparisonAppliesOnlyWithTheCheckmark() async throws {
        let model = await model()
        try await sheet(model).press("Uncommitted")
        #expect(model.query.scope == .branch())

        let screen = sheet(model)
        try await screen.press("Uncommitted")
        try await screen.press("Done")
        #expect(model.query.scope == .uncommitted)
    }

    @Test func aPickedBaseIsKeptWhileOtherKindsAreChosen() async throws {
        let model = await model()
        let screen = sheet(model)
        try await screen.press("origin/staging, on GitHub")
        try await screen.press("Uncommitted")
        try await screen.press("Changes on this branch")
        #expect(try await isChosen("origin/staging, on GitHub", on: screen))
        try await screen.press("Done")
        #expect(model.query.scope == .branch(base: "origin/staging"))

        try await screen.press("origin/main, on GitHub")
        try await screen.press("Done")
        #expect(model.query.scope == .branch(), "the default base is the same as none")
    }

    @Test func emptyListsSaySo() async throws {
        try await sheet(await model(refs: Sample.gitRefs(refs: []))).find("No branches")
        try await sheet(await model(refs: Sample.gitRefs(commits: [])), page: .commits).find("No commits")
        let searched = sheet(await model())
        try await searched.find("origin/main, on GitHub")
        try searched.type("release")
        try await searched.find("No matching refs")
    }

    @Test func aCutAnswerWithoutFilesIsNotCalledEmpty() async throws {
        let cut = Changes(
            repo: "cloud-swe", scope: Open(.branch), base: nil, head: nil, files: [],
            totals: .init(files: 0, added: 0, removed: 0), truncated: true)
        let model = await model(changes: cut)
        let screen = OnScreen(ChangesScreen(session: session, model: model).environment(Navigator()))
        try await screen.wait("the totals") { screen.labels.contains { $0.hasPrefix("0 files") } }
        #expect(!screen.labels.contains("No changes yet"))
        #expect(model.changes.value?.payload?.contains("Showing the first part of the changes.") == true)
    }

    @Test func voiceOverHearsWhichCountIsWhich() async throws {
        try await OnScreen(DSDiffCountLabel(additions: 412, deletions: 37)).find("412 lines added, 37 lines removed")
    }
}

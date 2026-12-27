import SwiftUI
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct SessionPanelModelTests {
    @Test func aRunningSandboxIsReadOnceWithoutPatches() async throws {
        let (state, session) = running()
        let service = SampleService(state)
        let model = SessionPanelModel(session: session, service: service, kept: KeptChangeTotals())

        #expect(model.changes == .loading)
        await model.load()

        #expect(model.changes == .loaded(try #require(state.changes).totals))
        #expect(service.calls(to: .changes) == [.changes(session.id, ChangesQuery(patches: false))])

        // Opening the panel again inside the same model never asks a second time.
        await model.load()
        #expect(service.calls(to: .changes).count == 1)
    }

    @Test func asleepOrRepoLessSessionsAreNotReadAtAll() async {
        let service = SampleService(.chats)
        let asleep = SessionPanelModel(session: SampleState.darkModeChat, service: service)
        #expect(asleep.changes == .asleep)
        await asleep.load()
        #expect(asleep.changes == .asleep)

        let noRepoSession = Sample.session(title: "Try the desktop in a sandbox", workspace: .running, repos: [])
        let noRepo = SessionPanelModel(session: noRepoSession, service: service)
        #expect(noRepo.changes == .noRepository)
        await noRepo.load()
        #expect(service.calls(to: .changes).isEmpty)
    }

    @Test func aFailedReadLeavesTheRowWithoutATotal() async {
        let (state, session) = running()
        let service = SampleService(state)
        service.onEvery(.changes, .fail(.refusal(.sandboxDeleted)))
        let model = SessionPanelModel(session: session, service: service, kept: KeptChangeTotals())

        await model.load()
        #expect(model.changes == .unavailable)
        #expect(service.calls(to: .changes).count == 1)
    }

    @Test func theNextOpenShowsTheLastTotalsAtOnceAndReadsAgainBehindThem() async throws {
        let (state, session) = running()
        let service = SampleService(state)
        let kept = KeptChangeTotals()
        let first = SessionPanelModel(session: session, service: service, kept: kept)
        await first.load()
        let before = try #require(state.changes).totals

        let fewer = Sample.changes(files: [Sample.fileChange()])
        let after = fewer.totals
        #expect(after != before)
        service.update { $0.changes = fewer }
        let next = SessionPanelModel(session: session, service: service, kept: kept)
        #expect(next.changes == .loaded(before))
        await next.load()
        #expect(next.changes == .loaded(after))
        #expect(service.calls(to: .changes).count == 2)

        // A failed read keeps what was shown.
        service.onEvery(.changes, .fail(.noAnswer))
        let offline = SessionPanelModel(session: session, service: service, kept: kept)
        await offline.load()
        #expect(offline.changes == .loaded(after))
    }

    private func running() -> (SampleState, Session) {
        var state = SampleState.chats
        state.changes = Sample.changes()
        let session = SampleState.darkModeChat.changing {
            $0.workspace = Workspace(id: $0.workspace.id, state: Open(.running))
        }
        state.sessions[session.id] = session
        return (state, session)
    }
}

struct SessionPanelOnScreenTests {
    @Test func aChatWithoutARepositorySaysSo() async throws {
        let panel = SessionPanelSheet(session: Sample.session(repos: []), service: SampleService())
        try await OnScreen(panel.environment(Navigator())).find("Changes, No repository")
    }
}

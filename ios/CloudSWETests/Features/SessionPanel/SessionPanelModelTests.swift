import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct SessionPanelModelTests {
    @Test func aRunningSandboxIsReadOnceWithoutPatches() async throws {
        let (state, session) = running()
        let service = SampleService(state)
        let model = SessionPanelModel(session: session, service: service)

        #expect(model.changes == .loading)
        await model.load()

        #expect(model.changes == .loaded(try #require(state.changes).totals))
        let calls = service.calls(to: .changes)
        #expect(calls.count == 1)
        guard case .changes(let id, let query) = try #require(calls.first) else {
            Issue.record("Expected a changes call")
            return
        }
        #expect(id == session.id)
        #expect(query.patches == false)

        // Opening the panel again inside the same model never asks a second time.
        await model.load()
        #expect(service.calls(to: .changes).count == 1)
    }

    @Test func aSleepingSandboxIsNotReadAtAll() async {
        let service = SampleService(.chats)
        let model = SessionPanelModel(session: SampleState.darkModeChat, service: service)

        #expect(model.changes == .asleep)
        await model.load()
        #expect(model.changes == .asleep)
        #expect(service.calls(to: .changes).isEmpty)
    }

    @Test func aChatWithoutARepositoryReadsNothing() async {
        let service = SampleService(.chats)
        let session = Sample.session(title: "Try E2B desktop sandboxes", workspace: .running, repos: [])
        let model = SessionPanelModel(session: session, service: service)

        #expect(model.changes == .noRepository)
        await model.load()
        #expect(service.calls(to: .changes).isEmpty)
    }

    @Test func aFailedReadLeavesTheRowWithoutATotal() async {
        let (state, session) = running()
        let service = SampleService(state)
        service.onEvery(.changes, .fail(.refusal(.sandboxDeleted)))
        let model = SessionPanelModel(session: session, service: service)

        await model.load()
        #expect(model.changes == .unavailable)
        #expect(service.calls(to: .changes).count == 1)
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

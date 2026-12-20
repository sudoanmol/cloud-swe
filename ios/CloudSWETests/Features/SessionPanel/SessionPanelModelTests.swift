import Foundation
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

    @Test func asleepOrRepoLessSessionsAreNotReadAtAll() async {
        let service = SampleService(.chats)
        let asleep = SessionPanelModel(session: SampleState.darkModeChat, service: service)
        #expect(asleep.changes == .asleep)
        await asleep.load()
        #expect(asleep.changes == .asleep)

        let noRepoSession = Sample.session(title: "Try E2B desktop sandboxes", workspace: .running, repos: [])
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

    @Test func theDeviceIsReadOnEveryOpeningEvenWhileTheSandboxSleeps() async {
        var state = SampleState.chats
        state.device = Self.liveDevice
        let service = SampleService(state)
        let kept = KeptChangeTotals()
        let model = SessionPanelModel(session: SampleState.darkModeChat, service: service, kept: kept)

        #expect(model.deviceIsLive == false)
        await model.load()
        #expect(model.deviceIsLive)
        #expect(service.calls(to: .device) == [.device(SampleState.darkModeChat.id)])
        // The sandbox is asleep, and the device read is no reason to wake it.
        #expect(service.calls(to: .changes).isEmpty)

        // The next opening starts from what the last one saw, and asks again.
        service.update { $0.device = .off }
        let next = SessionPanelModel(session: SampleState.darkModeChat, service: service, kept: kept)
        #expect(next.deviceIsLive)
        await next.load()
        #expect(next.deviceIsLive == false)
        #expect(service.calls(to: .device).count == 2)
    }

    @Test func aFailedDeviceReadLeavesTheRowAsItWas() async {
        let service = SampleService(.chats)
        let kept = KeptChangeTotals()
        kept.liveDevices = [SampleState.darkModeChat.id]
        service.onEvery(.device, .fail(.noAnswer))
        let model = SessionPanelModel(session: SampleState.darkModeChat, service: service, kept: kept)

        await model.load()
        #expect(model.deviceIsLive)
    }

    private static let liveDevice = Device.live(
        .init(stream: .whep(URL(string: "https://stream.example.test/play/1")!), model: "iPhone 17 Pro"))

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

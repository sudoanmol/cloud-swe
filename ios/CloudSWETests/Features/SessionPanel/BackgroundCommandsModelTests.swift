import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct BackgroundCommandsModelTests {
    @Test func stoppingARunningCommandTakesTheServersAnswer() async throws {
        let (session, command) = running()
        let service = SampleService(state(session))
        let model = BackgroundCommandsModel(session: session, service: service)

        await model.stop(command)

        #expect(model.stopping.isEmpty)
        #expect(model.failure == nil)
        #expect(service.calls(to: .stopBackgroundCommand).count == 1)
        let stopped = try #require(model.commands.first)
        guard case .exited(let exited) = stopped.state else {
            Issue.record("Expected the command to have ended")
            return
        }
        #expect(exited.termination.known == .stopped)
        #expect(exited.stoppedBy?.known == .user)
    }

    @Test func aSleepingSandboxOnlyReadsStopping() async throws {
        let (runningSession, command) = running()
        let session = runningSession.changing {
            $0.workspace = Workspace(id: $0.workspace.id, state: Open(.stopped))
        }
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))

        await model.stop(command)

        let answer = try #require(model.commands.first)
        guard case .running(let stopping) = answer.state else {
            Issue.record("Expected the command to still be running")
            return
        }
        #expect(stopping)
        #expect(
            SessionPanelText.commandLine(answer, asleep: true, now: Sample.now)
                == "Stopping when the sandbox wakes")
    }

    @Test func aStopOnItsWayShowsWhileItWaits() async throws {
        let (session, command) = running()
        let service = SampleService(state(session))
        let gate = service.holdNext(.stopBackgroundCommand)
        let model = BackgroundCommandsModel(session: session, service: service)

        let task = Task { await model.stop(command) }
        await gate.arrived()
        #expect(model.isStopping(command))
        #expect(model.stopping.contains(command.id))

        gate.release()
        await task.value
        #expect(!model.isStopping(command))
    }

    @Test func aRefusedStopSaysWhyAndLeavesTheCommand() async throws {
        let (session, command) = running()
        let service = SampleService(state(session))
        service.onNext(.stopBackgroundCommand, .fail(.refusal(.runNotActive)))
        let model = BackgroundCommandsModel(session: session, service: service)

        await model.stop(command)

        #expect(model.failure?.code == .runNotActive)
        #expect(!model.isStopping(command))
        #expect(model.commands.first?.id == command.id)
    }

    @Test func anOlderSessionSnapshotDoesNotUndoAStop() async throws {
        let (session, command) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))
        await model.stop(command)

        model.adopt(session)

        let held = try #require(model.commands.first)
        guard case .exited = held.state else {
            Issue.record("Expected the confirmed stop to stay")
            return
        }
    }

    @Test func aNewerSnapshotIsAdoptedWhenNoOneStoppedThatCommand() async throws {
        let (session, _) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))
        let added = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        let newer = session.changing { $0.backgroundCommands = [added] }

        model.adopt(newer)

        #expect(model.commands.map(\.id) == [added.id])
    }

    private func running() -> (Session, BackgroundCommand) {
        let command = Sample.backgroundCommand(
            "pnpm dev", state: .running(stopping: false), startedAt: Sample.ago(minutes: 12))
        let session = Sample.session(
            title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])
        return (session, command)
    }

    private func state(_ session: Session) -> SampleState {
        var state = SampleState()
        state.add(session)
        return state
    }
}

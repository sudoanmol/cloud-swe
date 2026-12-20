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

        // A second stop tap while the first is in flight is ignored.
        await model.stop(command)
        #expect(service.calls(to: .stopBackgroundCommand).count == 1)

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

        // A failed stop must not block adopting a later server snapshot for the same command.
        let stoppingCommand = BackgroundCommand(
            id: command.id, command: command.command, cwd: command.cwd, conversationId: command.conversationId,
            startedAt: command.startedAt, checkedAt: Sample.now, state: .running(stopping: true))
        let newer = session.changing { $0.backgroundCommands = [stoppingCommand] }
        model.adopt(newer)
        #expect(model.commands.first?.state == .running(stopping: true))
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

    @Test func aCommandTheOutputScreenSawEndedShowsAsEnded() async throws {
        let (session, command) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))
        let ended = BackgroundCommand(
            id: command.id, command: command.command, cwd: command.cwd, conversationId: command.conversationId,
            startedAt: command.startedAt, checkedAt: Sample.now, state: Sample.exited())

        model.observe(ended)

        #expect(model.running.isEmpty)
        #expect(model.ended.map(\.id) == [command.id])
    }

    @Test func aSnapshotThatIsStillRunningDoesNotUndoWhatTheOutputScreenSaw() async throws {
        let (session, command) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))
        model.observe(
            BackgroundCommand(
                id: command.id, command: command.command, cwd: command.cwd, conversationId: command.conversationId,
                startedAt: command.startedAt, checkedAt: Sample.now, state: Sample.exited()))

        model.adopt(session)

        #expect(model.running.isEmpty)
        #expect(model.ended.count == 1)
    }

    @Test func aLaterCheckOfARunningCommandReplacesAnEarlierOneAndAnEarlierOneDoesNot() async throws {
        let (session, command) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))
        func checked(_ at: Date?) -> BackgroundCommand {
            BackgroundCommand(
                id: command.id, command: command.command, cwd: command.cwd, conversationId: command.conversationId,
                startedAt: command.startedAt, checkedAt: at, state: .running(stopping: false))
        }
        let later = Sample.now
        let earlier = later.addingTimeInterval(-90)

        model.observe(checked(later))
        #expect(model.commands.first?.checkedAt == later)
        model.observe(checked(earlier))
        #expect(model.commands.first?.checkedAt == later)
    }

    @Test func aCommandTheListDoesNotHoldIsNotAdded() async throws {
        let (session, _) = running()
        let model = BackgroundCommandsModel(session: session, service: SampleService(state(session)))

        model.observe(Sample.backgroundCommand("other", state: .running(stopping: false)))

        #expect(model.commands.count == 1)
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

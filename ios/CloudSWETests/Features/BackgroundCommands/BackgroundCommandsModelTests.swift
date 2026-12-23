import Foundation
import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct BackgroundCommandsModelTests {
    private let rig = CommandRig()
    private var model: BackgroundCommandsModel { rig.list }
    private var command: BackgroundCommand { rig.command }

    /// The chat's one command as the list shows it.
    private var shown: BackgroundCommand? { rig.looks.commands(of: rig.session).first }

    @Test func stoppingARunningCommandTakesTheServersAnswer() async {
        await model.stop(command)

        #expect(model.stopping.isEmpty)
        #expect(model.failure == nil)
        #expect(rig.service.calls(to: .stopBackgroundCommand).count == 1)
        guard case .exited(let exited) = shown?.state else {
            Issue.record("Expected the command to have ended")
            return
        }
        #expect(exited.termination.known == .stopped)
        #expect(exited.stoppedBy?.known == .user)
    }

    @Test func aSleepingSandboxOnlyReadsStopping() async {
        let rig = CommandRig(workspace: .stopped)

        await rig.list.stop(command)

        #expect(rig.looks.commands(of: rig.session).first?.state == .running(stopping: true))
    }

    @Test func aStopOnItsWayShowsWhileItWaits() async {
        let gate = rig.service.holdNext(.stopBackgroundCommand)

        let task = Task { await model.stop(command) }
        await gate.arrived()
        #expect(model.stopping.contains(command.id))

        // A second stop tap while the first is in flight is ignored.
        await model.stop(command)
        #expect(rig.service.calls(to: .stopBackgroundCommand).count == 1)

        gate.release()
        await task.value
        #expect(!model.stopping.contains(command.id))
    }

    @Test func aRefusedStopSaysWhyAndLeavesTheCommand() async {
        rig.service.onNext(.stopBackgroundCommand, .fail(.refusal(.runNotActive)))

        await model.stop(command)

        #expect(model.failure?.code == .runNotActive)
        #expect(!model.stopping.contains(command.id))
        #expect(shown?.id == command.id)
    }

    @Test func anOlderSessionSnapshotDoesNotUndoAStop() async {
        await model.stop(command)

        guard case .exited = shown?.state else {
            Issue.record("Expected the confirmed stop to stay")
            return
        }
    }

    @Test func aNewerSnapshotIsAdoptedWhenNoOneStoppedThatCommand() {
        rig.looks.add(command)
        let added = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        let newer = rig.session.changing { $0.backgroundCommands = [added] }

        #expect(rig.looks.commands(of: newer) == [added])
    }

    @Test func aCommandTheOutputScreenSawEndedShowsAsEnded() {
        let ended = command.seen()

        rig.looks.add(ended)

        #expect(rig.looks.commands(of: rig.session) == [ended])
    }

    @Test func aSnapshotThatIsStillRunningDoesNotUndoWhatTheOutputScreenSaw() {
        let ended = command.seen()
        rig.looks.add(ended)

        let later = command.seen(command.state, at: Sample.now.addingTimeInterval(60))
        let newer = rig.session.changing { $0.backgroundCommands = [later] }

        #expect(rig.looks.commands(of: newer) == [ended])
    }

    @Test func aLaterCheckOfARunningCommandReplacesAnEarlierOneAndAnEarlierOneDoesNot() {
        let later = Sample.now

        rig.looks.add(command.seen(command.state, at: later))
        #expect(shown?.checkedAt == later)
        rig.looks.add(command.seen(command.state, at: later.addingTimeInterval(-90)))
        #expect(shown?.checkedAt == later)
    }

    @Test func aCommandTheListDoesNotHoldIsNotAdded() {
        rig.looks.add(Sample.backgroundCommand("other"))

        #expect(rig.looks.commands(of: rig.session).count == 1)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct BackgroundCommandsOnScreenTests {
    /// No other test may use these names: looks are kept by command for the app's life.
    @Test func onlyARunningCommandOffersStopAndEachOpensItsOutput() async throws {
        let commands = [
            Sample.backgroundCommand("pnpm storybook"), Sample.backgroundCommand("pnpm install", state: .starting),
            Sample.backgroundCommand("pnpm watch", state: .running(stopping: true)),
        ]
        let session = Sample.session(backgroundCommands: commands)
        let navigator = Navigator()
        let screen = OnScreen(
            BackgroundCommandsScreen(session: session, service: SampleService(), now: { Sample.now })
                .environment(navigator))
        try await screen.find("Stop pnpm storybook")
        #expect(screen.labels.filter { $0.hasPrefix("Stop ") } == ["Stop pnpm storybook"])
        try await screen.press("pnpm install, Starting")
        #expect(navigator.sheets == [.backgroundOutput(session.id, commandID: commands[1].id.rawValue)])
    }

    @Test func copyTakesTheOutputOrTheCommandWhenThereIsNone() async throws {
        for output in ["", "Listening on 3000"] {
            let command = Sample.backgroundCommand("pnpm dev", state: Sample.exited())
            let session = Sample.session(backgroundCommands: [command])
            var state = SampleState()
            state.add(session)
            state.outputs[command.id] = Sample.backgroundOutput(output, command: command)
            let service = SampleService(state)
            let gate = service.holdNext(.backgroundOutput)
            let screen = OnScreen(
                BackgroundOutputScreen(
                    sessionID: session.id, commandID: command.id.rawValue, service: service, now: { Sample.now }))
            await gate.arrived()
            #expect(try await screen.find("Copy output").accessibilityTraits.contains(.notEnabled))
            gate.release()
            try await screen.find("Output")
            #expect(screen.labels.contains("No output yet.") == output.isEmpty)
            try await screen.press("Copy output")
            #expect(UIPasteboard.general.string == (output.isEmpty ? "pnpm dev" : output))
        }
    }
}

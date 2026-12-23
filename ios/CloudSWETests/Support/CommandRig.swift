import Foundation

@testable import CloudSWE

/// A chat whose agent runs one background command, "pnpm dev", which has written "abc".
final class CommandRig {
    let command: BackgroundCommand
    let session: Session
    let service: SampleService
    let looks = BackgroundCommandLooks()
    /// The output screen's waits between reads. A test changes the world during one, by its number from 1.
    private(set) var waits: [Duration] = []
    var duringWait: (CommandRig, Int) -> Void = { _, _ in }

    private(set) lazy var list = BackgroundCommandsModel(session: session.id, service: service, looks: looks)
    private(set) lazy var output = BackgroundOutputModel(
        session: session.id, commandID: command.id, service: service, looks: looks,
        sleep: { @MainActor [unowned self] in
            waits.append($0)
            duringWait(self, waits.count)
        })

    init(_ state: BackgroundCommand.State = .running(stopping: false), workspace: Workspace.State = .running) {
        command = Sample.backgroundCommand(state: state)
        session = Sample.session(workspace: workspace, backgroundCommands: [command])
        var state = SampleState()
        state.add(session)
        service = SampleService(state)
        write("abc")
    }

    /// Everything the command has written so far.
    func write(_ text: String) {
        answer(Sample.backgroundOutput(text, command: command))
    }

    /// The server holds only the output from `offset` on.
    func write(_ text: String, from offset: Int, live: Bool = true) {
        answer(BackgroundOutput(command: command, live: live, offset: offset, text: text))
    }

    /// The command ends on the server.
    @discardableResult
    func end() -> BackgroundCommand {
        let ended = command.seen()
        service.update { [session] in $0.store(session.changing { $0.backgroundCommands = [ended] }) }
        return ended
    }

    private func answer(_ output: BackgroundOutput) {
        service.update { [command] in $0.outputs[command.id] = output }
    }
}

extension BackgroundCommand {
    /// This command as a later check found it.
    func seen(_ state: State = Sample.exited(), at checkedAt: Date = Sample.now) -> BackgroundCommand {
        var copy = self
        copy.state = state
        copy.checkedAt = checkedAt
        return copy
    }
}

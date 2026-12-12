import Foundation
import Observation

/// The background commands list's state: the commands a session snapshot holds, and the one stop this screen asked
/// for. A stop replaces its command with the server's answer, so a sleeping sandbox's `running(stopping: true)` shows
/// at once.
@Observable
final class BackgroundCommandsModel {
    private(set) var commands: [BackgroundCommand]
    /// Commands whose Stop is on its way; their button shows a spinner.
    private(set) var stopping: Set<BackgroundCommandID> = []
    var failure: ServiceError?

    private let session: SessionID
    private let service: any CloudService
    @ObservationIgnored private var acted: Set<BackgroundCommandID> = []

    init(session: Session, service: any CloudService) {
        self.session = session.id
        self.service = service
        commands = session.backgroundCommands
    }

    var running: [BackgroundCommand] {
        commands.filter { SessionPanelText.isOpen($0.state) }
    }

    var ended: [BackgroundCommand] {
        commands.filter { !SessionPanelText.isOpen($0.state) }
    }

    func isStopping(_ command: BackgroundCommand) -> Bool {
        stopping.contains(command.id)
    }

    /// Adopts a newer session snapshot, without undoing what stop already confirmed, or what an output read has seen
    /// since the server last checked the command.
    func adopt(_ session: Session) {
        let held = Dictionary(uniqueKeysWithValues: commands.map { ($0.id, $0) })
        commands = session.backgroundCommands.map { fresh in
            guard let old = held[fresh.id] else { return fresh }
            if acted.contains(fresh.id), SessionPanelText.isOpen(fresh.state) { return old }
            return old.supersedes(fresh) ? old : fresh
        }
    }

    /// A command as an output screen has just read it: shown if it is a later look than the one held. A command the
    /// list doesn't hold is left out; the session snapshot is what adds commands.
    func observe(_ command: BackgroundCommand) {
        guard let index = commands.firstIndex(where: { $0.id == command.id }), command.supersedes(commands[index]) else {
            return
        }
        commands[index] = command
    }

    /// Stops one command. Silence means it was already stopping, or the sandbox is asleep and only reads `stopping`.
    func stop(_ command: BackgroundCommand) async {
        guard !stopping.contains(command.id), SessionPanelText.isOpen(command.state) else { return }
        stopping.insert(command.id)
        acted.insert(command.id)
        defer { stopping.remove(command.id) }
        do {
            let updated = try await service.stopBackgroundCommand(command.id, in: session)
            replace(updated)
        } catch is CancellationError {
            // The screen went away; the server keeps its answer and a reopen reads it.
        } catch {
            failure = ServiceError(thrown: error)
        }
    }

    private func replace(_ command: BackgroundCommand) {
        if let index = commands.firstIndex(where: { $0.id == command.id }) {
            commands[index] = command
        } else {
            commands.insert(command, at: 0)
        }
    }
}

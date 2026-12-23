import Foundation
import Observation

/// Stops the background commands of a session. The server's answer is kept as the latest look at the command, so a
/// sleeping sandbox's `running(stopping: true)` shows at once.
@Observable
final class BackgroundCommandsModel {
    /// Commands whose Stop is on its way; their button shows a spinner.
    private(set) var stopping: Set<BackgroundCommandID> = []
    var failure: ServiceError?

    private let session: SessionID
    private let service: any CloudService
    private let looks: BackgroundCommandLooks

    init(session: SessionID, service: any CloudService, looks: BackgroundCommandLooks = .shared) {
        self.session = session
        self.service = service
        self.looks = looks
    }

    func stop(_ command: BackgroundCommand) async {
        guard !stopping.contains(command.id), command.isOpen else { return }
        stopping.insert(command.id)
        defer { stopping.remove(command.id) }
        do {
            looks.add(try await service.stopBackgroundCommand(command.id, in: session))
        } catch is CancellationError {
            // The screen went away; the server keeps its answer and a reopen reads it.
        } catch {
            failure = ServiceError(thrown: error)
        }
    }
}

/// Each background command as a stop or an output read last answered it. The server updates a session's
/// `backgroundCommands` only when it checks, so a command that has just ended shows as ended in the list with no extra
/// read.
@Observable
final class BackgroundCommandLooks {
    static let shared = BackgroundCommandLooks()

    private var latest: [BackgroundCommandID: BackgroundCommand] = [:]

    func add(_ command: BackgroundCommand) {
        if latest[command.id].map(command.supersedes) ?? true { latest[command.id] = command }
    }

    /// The session's commands, each at its latest look.
    func commands(of session: Session) -> [BackgroundCommand] {
        session.backgroundCommands.map { listed in
            guard let seen = latest[listed.id], seen.supersedes(listed) else { return listed }
            return seen
        }
    }
}

nonisolated extension BackgroundCommand {
    /// Not ended yet.
    var isOpen: Bool {
        switch state {
        case .starting, .running: true
        case .exited, .lost, .unknown: false
        }
    }

    var isStopping: Bool { state == .running(stopping: true) }

    /// Whether this is a later look at the command than `other`: one that ended stays ended, one told to stop stays
    /// so, and of two alike the one the server checked later wins.
    fileprivate func supersedes(_ other: BackgroundCommand) -> Bool {
        if isOpen != other.isOpen { return !isOpen }
        guard isOpen else { return false }
        if isStopping != other.isStopping { return isStopping }
        return (checkedAt ?? .distantPast) > (other.checkedAt ?? .distantPast)
    }
}

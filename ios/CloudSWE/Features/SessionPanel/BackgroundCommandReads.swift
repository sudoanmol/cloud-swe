import Combine
import Foundation

/// A background command as the output screen last read it, passed to the list screen under it. The list reads the
/// session's `backgroundCommands`, which the server updates only when it checks; an output read comes back with the
/// command's state at that moment, so a command that has ended shows as ended in the list too, with no extra read.
enum BackgroundCommandReads {
    private static let name = Notification.Name("CloudSWE.backgroundCommandRead")
    private static let commandKey = "command"
    private static let sessionKey = "session"

    static func post(_ command: BackgroundCommand, in session: SessionID) {
        NotificationCenter.default.post(
            name: name, object: nil, userInfo: [commandKey: command, sessionKey: session])
    }

    /// The commands of `session` that an output screen has read, as they were read.
    static func commands(in session: SessionID) -> AnyPublisher<BackgroundCommand, Never> {
        NotificationCenter.default.publisher(for: name)
            .compactMap { note -> BackgroundCommand? in
                guard (note.userInfo?[sessionKey] as? SessionID) == session else { return nil }
                return note.userInfo?[commandKey] as? BackgroundCommand
            }
            .eraseToAnyPublisher()
    }
}

nonisolated extension BackgroundCommand {
    /// Whether this is a later look at the same command than `other`, so a list holding `other` should show this.
    /// An ended command stays ended; of two running ones the one the server checked later wins.
    func supersedes(_ other: BackgroundCommand) -> Bool {
        guard id == other.id else { return false }
        let isOpen = SessionPanelText.isOpen(state)
        let wasOpen = SessionPanelText.isOpen(other.state)
        if wasOpen != isOpen { return wasOpen }
        guard isOpen else { return false }
        guard let checked = checkedAt else { return false }
        guard let before = other.checkedAt else { return true }
        return checked > before
    }
}

import Foundation

/// A background command as the output screen last read it, handed to the commands list under it. The list reads the
/// session's `backgroundCommands`, which the server updates only when it checks; an output read comes back with the
/// command's state at that moment, so a command that has ended shows as ended in the list too, with no extra read.
///
/// The two screens are sheets the app shell opens from routes, so neither holds the other: the list registers here
/// while it is on screen, and each read is handed straight to it.
enum BackgroundCommandReads {
    private static var lists: [SessionID: (token: UUID, observe: (BackgroundCommand) -> Void)] = [:]

    /// The commands list of `session` hears every read until `stop` is called with the token returned.
    static func listen(in session: SessionID, _ observe: @escaping (BackgroundCommand) -> Void) -> UUID {
        let token = UUID()
        lists[session] = (token, observe)
        return token
    }

    static func stop(_ token: UUID, in session: SessionID) {
        if lists[session]?.token == token { lists[session] = nil }
    }

    static func hand(_ command: BackgroundCommand, in session: SessionID) {
        lists[session]?.observe(command)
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

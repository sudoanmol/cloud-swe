import Foundation
import Observation

/// Which chats the person has already looked at. The server keeps no read state, so this lives on this phone only:
/// a chat is unread when it changed after it was last opened here. Chats that existed before the app was first run
/// start out read, so a fresh install doesn't mark everything.
@Observable
final class ReadState {
    private var seen: [String: Date]
    private let baseline: Date
    @ObservationIgnored private let defaults: UserDefaults

    private static let seenKey = "readState.seen"
    private static let baselineKey = "readState.baseline"

    init(defaults: UserDefaults = .standard, now: Date = .now) {
        self.defaults = defaults
        let stored = defaults.dictionary(forKey: Self.seenKey) as? [String: Date]
        seen = stored ?? [:]
        if let saved = defaults.object(forKey: Self.baselineKey) as? Date {
            baseline = saved
        } else {
            baseline = now
            defaults.set(now, forKey: Self.baselineKey)
        }
    }

    /// True when the chat changed after it was last opened on this phone.
    func isUnread(_ chat: SessionSummary) -> Bool {
        chat.updatedAt > (seen[chat.id.rawValue] ?? baseline)
    }

    /// Call when a chat is opened, while it is on screen and changes, and for "Mark as read".
    func markRead(_ session: SessionID, updatedAt: Date) {
        guard updatedAt > (seen[session.rawValue] ?? .distantPast) else { return }
        seen[session.rawValue] = updatedAt
        defaults.set(seen, forKey: Self.seenKey)
    }

    func markRead(_ chat: SessionSummary) {
        markRead(chat.id, updatedAt: chat.updatedAt)
    }

    /// Forgets every chat, for a sign-out: the next sign-in starts from the same baseline as a fresh install.
    func reset() {
        seen = [:]
        defaults.removeObject(forKey: Self.seenKey)
        defaults.removeObject(forKey: Self.baselineKey)
    }

    /// Forgets a chat that was deleted or archived for good.
    func forget(_ session: SessionID) {
        guard seen.removeValue(forKey: session.rawValue) != nil else { return }
        defaults.set(seen, forKey: Self.seenKey)
    }
}

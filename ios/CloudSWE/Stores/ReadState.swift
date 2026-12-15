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
        let baseline: Date
        if let saved = defaults.object(forKey: Self.baselineKey) as? Date {
            baseline = saved
        } else {
            baseline = now
            defaults.set(now, forKey: Self.baselineKey)
        }
        self.baseline = baseline
        let stored = defaults.dictionary(forKey: Self.seenKey) as? [String: Date] ?? [:]
        // A chat read up to the baseline or earlier reads the same with no entry, so it needs none.
        let kept = stored.filter { $0.value > baseline }
        seen = kept
        if kept.count != stored.count { defaults.set(kept, forKey: Self.seenKey) }
    }

    /// True when the chat changed after it was last opened on this phone.
    func isUnread(_ chat: SessionSummary) -> Bool {
        chat.updatedAt > (seen[chat.id.rawValue] ?? baseline)
    }

    /// Call when a chat is opened, when it is left, and for "Mark as read". A chat already read that far changes
    /// nothing, so the rows that show it don't redraw.
    func markRead(_ session: SessionID, updatedAt: Date) {
        guard updatedAt > (seen[session.rawValue] ?? baseline) else { return }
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
}

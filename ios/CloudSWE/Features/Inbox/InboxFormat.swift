import Foundation

/// The words the Inbox puts around its data, as plain strings so the cards, the rows and the tests all agree.
nonisolated enum InboxFormat {
    /// A short age the way the board draws it: `2m`, `5h`, `Sat`, then `Nov 10` for anything a week old or older.
    static func relativeTime(_ date: Date, now: Date, locale: Locale = .current) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3_600 { return "\(Int(seconds / 60))m" }
        if seconds < 86_400 { return "\(Int(seconds / 3_600))h" }
        if seconds < 7 * 86_400 {
            return date.formatted(.dateTime.weekday(.abbreviated).locale(locale))
        }
        return date.formatted(.dateTime.month(.abbreviated).day().locale(locale))
    }

    /// A chat's name. The server leaves it empty until the first message names the chat.
    static func title(of chat: SessionSummary) -> String {
        chat.title ?? "Untitled chat"
    }

    /// The board's status words for a chat that is still working or is over.
    static func statusWord(of chat: SessionSummary) -> String {
        switch chat.run {
        case .running, .cancelling, .retrying: "still working"
        case .completed: "finished"
        case .failed: "failed"
        case .cancelled: "stopped"
        case .uncertain: "outcome unknown"
        case .idle, .unknown: "waiting"
        }
    }

    /// The server's message, or a plain one when the request never got an answer.
    static func message(for error: ServiceError) -> String {
        switch error {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again, then try again."
        case .noAnswer: "The server didn't answer. Check your connection and try again."
        case .badAnswer: "The server's answer wasn't something we could read. Try again."
        }
    }
}

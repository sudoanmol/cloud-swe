import Foundation

/// The words the Chats and Search screens make out of protocol values.
nonisolated enum ChatText {
    static func title(_ chat: SessionSummary) -> String { chat.title ?? "New chat" }

    /// The start of the newest message as plain words, not the markdown the model wrote it in.
    static func preview(_ chat: SessionSummary) -> String {
        chat.preview.map(PreviewText.plain) ?? "No messages yet"
    }

    /// The repository without its owner: `cloud-swe`.
    static func repository(_ chat: SessionSummary) -> String? {
        chat.baseRepo.map { shortName($0.name) }
    }

    static func shortName(_ repository: String) -> String {
        repository.split(separator: "/").last.map(String.init) ?? repository
    }

    /// Where a chat's work stands, in a word or two. Nil when there is nothing to say.
    static func status(_ chat: SessionSummary) -> String? {
        if chat.needsYou { return "Needs you" }
        return switch chat.run {
        case .running: "Running"
        case .cancelling: "Stopping"
        case .retrying: "Retrying"
        case .completed: "Done"
        case .failed: "Failed"
        case .cancelled: "Stopped"
        case .uncertain: "Outcome unknown"
        case .idle, .unknown: nil
        }
    }

    /// The line under the title of a long-pressed chat: `Finished 2h ago · bubbles`.
    static func headline(
        _ chat: SessionSummary, now: Date, calendar: Calendar = .current, locale: Locale = .current
    ) -> String {
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
            .phrase(calendar: calendar, locale: locale)
        let state =
            switch chat.run {
            case .completed where !chat.needsYou: "Finished \(age)"
            case .idle where !chat.needsYou: "Updated \(age)"
            default: [status(chat), age].compactMap(\.self).joined(separator: " · ")
            }
        return [state, repository(chat)].compactMap(\.self).joined(separator: " · ")
    }

    /// The offline banner (04g): `since` is when the rows on screen were fetched.
    static func offline(since loadedAt: Date?, now: Date) -> String {
        guard let loadedAt else { return "No connection. Showing the chats loaded earlier." }
        return "No connection. Showing chats from \(ChatAge.elapsed(since: loadedAt, now: now).spoken())."
    }

    /// When an archived chat goes.
    static func deletion(days: Int) -> String {
        switch days {
        case 0: "Deleted today"
        case 1: "Deleted tomorrow"
        default: "Deleted in \(days) days"
        }
    }

    /// A title as the server will keep it: trimmed and cut to `SessionLimits.title`, counted as the server counts
    /// (UTF-16), never through the middle of a character. Nil when nothing is left.
    static func renamed(_ draft: String) -> String? {
        var title = ""
        var length = 0
        for character in draft.trimmingCharacters(in: .whitespacesAndNewlines) {
            length += character.utf16.count
            if length > SessionLimits.title { break }
            title.append(character)
        }
        title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? nil : title
    }

    /// Why a call failed. The server's message is shown as it is.
    static func failure(_ error: ServiceError) -> String {
        switch error {
        case .api(_, let message, _): message
        case .noAnswer: "There was no answer. Check your connection and try again."
        case .signedOut: "You're signed out. Sign in again."
        case .badAnswer: "The server's answer couldn't be read. Try again."
        }
    }
}

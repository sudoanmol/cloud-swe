import Foundation
import Synchronization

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
        case .waiting: "Waiting"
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

    /// The offline banner: `since` is when the rows on screen were fetched.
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

    /// A title as the server will keep it. Nil when nothing is left.
    static func renamed(_ draft: String) -> String? {
        draft.trimmingCharacters(in: .whitespacesAndNewlines).cut(to: SessionLimits.title).trimmedOrNil
    }
}

/// A chat's `preview` and a search snippet are the start of a message as the model wrote it, markdown and all. A row
/// shows them as plain words: code ticks, emphasis, link syntax, heading and list marks go, and the text they held stays.
nonisolated enum PreviewText {
    /// The plain words of the previews seen lately, so a row that redraws doesn't parse its markdown again. A list
    /// redraws its rows on every change, and a preview changes only with a new message.
    // Thread-safe, though it isn't marked `Sendable`.
    private nonisolated(unsafe) static let made = NSCache<NSString, NSString>()

    /// `text` without its markdown, on one line. Text that isn't valid markdown is kept as it is, minus stray marks.
    static func plain(_ text: String) -> String {
        if let known = made.object(forKey: text as NSString) { return known as String }
        let result = parse(text)
        made.setObject(result as NSString, forKey: text as NSString)
        return result
    }

    /// Counts the previews parsed inside `withValue`, so a test can check that a row drawn again parses nothing.
    @TaskLocal static var parses: ParseCount?

    final class ParseCount: Sendable {
        private let count = Mutex(0)

        var value: Int { count.withLock { $0 } }

        func add() { count.withLock { $0 += 1 } }
    }

    private static func parse(_ text: String) -> String {
        parses?.add()
        let lines = text.split(whereSeparator: \.isNewline).map { stripBlockMarks(String($0)) }
        let joined = lines.joined(separator: " ")
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
        let parsed = (try? AttributedString(markdown: joined, options: options)).map { String($0.characters) } ?? joined
        return collapse(removeStrayMarks(parsed))
    }

    /// Heading marks, quote marks and list bullets at the start of a line.
    private static func stripBlockMarks(_ line: String) -> String {
        line.replacing(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+)/, with: "")
    }

    /// A mark left over because a cut stretch of text opened a span it never closed: `` `cloud-swe-e2e `` or `**Done`.
    private static func removeStrayMarks(_ text: String) -> String {
        text.replacing("`", with: "").replacing("**", with: "").replacing("~~", with: "")
    }

    private static func collapse(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

nonisolated extension SessionSummary {
    /// The dot beside the chat. Nil when it is settled.
    var statusTone: DSStatusTone? {
        if needsYou { return .needsYou }
        if case .failed = run { return .failed }
        return isRunning ? .running : nil
    }
}

nonisolated extension String {
    /// Cut to one of the server's limits, counted as the server counts (UTF-16), never through the middle of a
    /// character.
    func cut(to limit: Int) -> String {
        var length = 0
        return String(prefix { character in
            length += character.utf16.count
            return length <= limit
        })
    }

    /// Without the white space around it; nil when nothing is left.
    var trimmedOrNil: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}

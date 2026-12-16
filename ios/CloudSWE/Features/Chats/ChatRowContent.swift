import Foundation

/// What one row of the main or archived list shows.
nonisolated struct ChatRowContent: Hashable, Sendable {
    var title: String
    var preview: String
    var previewTone: DSStatusTone?
    var statusTone: DSStatusTone?
    /// The agent is working and waits on nothing: the dot has a halo and the time is tinted.
    var isRunning = false
    var isEmphasized = false
    /// The age as of the `now` the row was made with. `at(_:)` gives the row at a later moment.
    var time: String
    var repository: String?
    var accessibilityLabel: String
    /// What the row was made from, for `at(_:)`.
    private let chat: SessionSummary
    private let isUnread: Bool
    private let isArchivedRow: Bool

    /// A row of the main list.
    init(
        _ chat: SessionSummary, isUnread: Bool, now: Date, calendar: Calendar = .current, locale: Locale = .current
    ) {
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
        self.chat = chat
        self.isUnread = isUnread
        isArchivedRow = false
        title = ChatText.title(chat)
        time = age.label(calendar: calendar, locale: locale)
        repository = ChatText.repository(chat)

        if chat.needsYou {
            statusTone = .needsYou
            previewTone = .needsYou
            preview = "Needs you · \(chat.openRequests) request\(chat.openRequests == 1 ? "" : "s")"
        } else if case .failed(let failure) = chat.run {
            statusTone = .failed
            previewTone = .failed
            preview = "Run failed · \(failure.message)"
        } else {
            preview = ChatText.preview(chat)
            if chat.isRunning {
                statusTone = .running
                isRunning = true
            } else if isUnread {
                statusTone = .unread
            }
        }
        isEmphasized = chat.isActive || isUnread

        accessibilityLabel = Self.spoken([
            statusTone.map(\.accessibilityName), isUnread && statusTone != .unread ? "Unread" : nil, title, preview,
            repository.map { "repository \($0)" }, age.spoken(calendar: calendar, locale: locale),
        ])
    }

    /// A row of the archived list, which counts down to deletion instead of showing a message.
    init(archived chat: SessionSummary, now: Date) {
        let age = ChatAge.elapsed(since: chat.archivedAt ?? chat.updatedAt, now: now)
        self.chat = chat
        isUnread = false
        isArchivedRow = true
        let days = chat.daysUntilDeletion(now: now)
        title = ChatText.title(chat)
        preview = days.map { ChatText.deletion(days: $0) } ?? ChatText.preview(chat)
        previewTone = days.map { $0 <= 1 } == true ? .failed : nil
        time = age.label()
        repository = ChatText.repository(chat)
        accessibilityLabel = Self.spoken([
            title, preview, repository.map { "repository \($0)" }, "archived \(age.spoken())",
        ])
    }

    /// The row as it reads at `now`, for a row that stays on screen while time passes. Everything that depends on the
    /// time is worked out again from the one moment: the age, an archived chat's countdown to deletion and its
    /// warning colour, and what VoiceOver speaks.
    func at(_ now: Date, calendar: Calendar = .current, locale: Locale = .current) -> ChatRowContent {
        isArchivedRow
            ? ChatRowContent(archived: chat, now: now)
            : ChatRowContent(chat, isUnread: isUnread, now: now, calendar: calendar, locale: locale)
    }

    private static func spoken(_ parts: [String?]) -> String {
        parts.compactMap(\.self).joined(separator: ", ")
    }
}

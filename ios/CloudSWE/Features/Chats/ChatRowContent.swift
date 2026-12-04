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
    var time: String
    var repository: String?
    var accessibilityLabel: String

    /// A row of the main list.
    init(
        _ chat: SessionSummary, isUnread: Bool, now: Date, calendar: Calendar = .current, locale: Locale = .current
    ) {
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
        title = ChatText.title(chat)
        preview = ChatText.preview(chat)
        time = age.label(calendar: calendar, locale: locale)
        repository = ChatText.repository(chat)

        if chat.needsYou {
            statusTone = .needsYou
            previewTone = .needsYou
            preview = "Needs you · \(chat.openRequests) request\(chat.openRequests == 1 ? "" : "s")"
        } else if chat.isRunning {
            statusTone = .running
            isRunning = true
        } else if case .failed(let failure) = chat.run {
            statusTone = .failed
            previewTone = .failed
            preview = "Run failed · \(failure.message)"
        } else if isUnread {
            statusTone = .unread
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

    private static func spoken(_ parts: [String?]) -> String {
        parts.compactMap(\.self).joined(separator: ", ")
    }
}

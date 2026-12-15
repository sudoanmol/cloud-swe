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
    /// The age as of the `now` the row was made with. `time(at:)` gives it at a later moment.
    var time: String
    /// What the age counts from: the main list's calendar age, or the archived list's time since archiving.
    private var age: Age
    var repository: String?
    var accessibilityLabel: String

    /// A row of the main list.
    init(
        _ chat: SessionSummary, isUnread: Bool, now: Date, calendar: Calendar = .current, locale: Locale = .current
    ) {
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
        self.age = .recent(chat.updatedAt)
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
        self.age = .elapsed(chat.archivedAt ?? chat.updatedAt)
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

    /// The row's trailing label at `now`, so it moves on while the row stays on screen.
    func time(at now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        switch age {
        case .recent(let date):
            ChatAge.recent(date, now: now, calendar: calendar).label(calendar: calendar, locale: locale)
        case .elapsed(let date): ChatAge.elapsed(since: date, now: now).label()
        }
    }

    private enum Age: Hashable, Sendable {
        case recent(Date)
        case elapsed(Date)
    }

    private static func spoken(_ parts: [String?]) -> String {
        parts.compactMap(\.self).joined(separator: ", ")
    }
}

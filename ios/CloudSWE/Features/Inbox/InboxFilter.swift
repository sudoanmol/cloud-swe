import Foundation

/// The four chips above the Inbox. `Needs you` is drawn with its own count; the others have none.
nonisolated enum InboxFilter: String, CaseIterable, Identifiable, Sendable {
    case all
    case needsYou
    case unread
    case done

    var id: Self { self }

    var title: String {
        switch self {
        case .all: "All"
        case .needsYou: "Needs you"
        case .unread: "Unread"
        case .done: "Done"
        }
    }
}

/// What the Inbox shows under the selected chip, taken from what the stores hold. A chip narrows each list: `Needs
/// you` keeps the open requests, `Unread` lists every chat that changed since it was last opened here, and `Done`
/// keeps the chats whose run finished.
nonisolated struct InboxContents: Equatable, Sendable {
    var requests: [InboxItem] = []
    var updates: [InboxUpdate] = []
    var unread: [SessionSummary] = []

    var isEmpty: Bool { requests.isEmpty && updates.isEmpty && unread.isEmpty }

    /// `updates` arrives newest first, as `SessionListStore.updates` gives it.
    static func of(
        _ filter: InboxFilter,
        requests: [InboxItem],
        updates: [SessionSummary],
        chats: [SessionSummary],
        isUnread: (SessionSummary) -> Bool
    ) -> InboxContents {
        switch filter {
        case .all:
            InboxContents(requests: requests, updates: updates.map(Self.update))
        case .needsYou:
            InboxContents(requests: requests)
        case .unread:
            InboxContents(unread: chats.filter(isUnread))
        case .done:
            InboxContents(updates: updates.compactMap { chat in
                guard case .completed = chat.run else { return nil }
                return Self.update(chat)
            })
        }
    }

    private static func update(_ chat: SessionSummary) -> InboxUpdate {
        if case .failed(let failure) = chat.run {
            return .failed(chat, message: failure.message)
        }
        return .finished(chat)
    }
}

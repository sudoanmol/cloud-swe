import SwiftUI

/// One headed group of the chat list, in the order they appear.
nonisolated struct ChatSection: Identifiable, Hashable, Sendable {
    enum Kind: String, CaseIterable {
        /// Running, or waiting on the user.
        case active = "Active"
        case today = "Today"
        case earlier = "Earlier"
    }

    let kind: Kind
    let chats: [SessionSummary]

    var id: Kind { kind }

    /// Groups rows that are already in list order. Empty groups are left out.
    static func group(_ chats: [SessionSummary], now: Date, calendar: Calendar) -> [ChatSection] {
        let grouped = Dictionary(grouping: chats) { chat -> Kind in
            if chat.isActive { return .active }
            return calendar.isDate(chat.updatedAt, inSameDayAs: now) ? .today : .earlier
        }
        return Kind.allCases.compactMap { kind in grouped[kind].map { ChatSection(kind: kind, chats: $0) } }
    }
}

/// What the Chats list shows under its chips: the main list in sections, or the archived chats, each with its
/// countdown to deletion.
struct ChatRows: View {
    let store: SessionListStore
    let readState: ReadState
    let filter: ChatFilter
    let actions: ChatActions
    @Binding var renaming: ChatRename?

    private var isArchive: Bool { filter == .archived }

    var body: some View {
        let list = isArchive ? store.archived : store.chats
        switch list.state {
        case .loading:
            PlaceholderChatRows()
        case .failed(let error):
            ListFailureRow(title: isArchive ? "Couldn't load archived chats" : "Couldn't load chats", error: error) {
                await list.refresh()
            }
        case .loaded:
            StaleListBanner(list: list, now: store.now())
            if store.chats(matching: filter).isEmpty && !list.hasMore {
                empty
            } else if isArchive {
                rows(list.rows, last: list.rows.last?.id)
            } else {
                sections
            }
            NextPageRow(list: list)
        }
    }

    @ViewBuilder private var empty: some View {
        switch filter {
        case .all:
            EmptyListRow(systemImage: "message", title: "No chats yet", actionTitle: "New chat") {
                actions.navigator.open(.newChat)
            }
        case .running: EmptyListRow(systemImage: "message", title: "Nothing running")
        case .needsYou: EmptyListRow(systemImage: "message", title: "Nothing needs you")
        case .archived: EmptyListRow(systemImage: "archivebox", title: "No archived chats")
        }
    }

    private var sections: some View {
        let sections = store.chatSections(filter)
        let last = sections.last?.chats.last?.id
        return ForEach(sections) { section in
            DSSectionHeader(section.kind.rawValue)
                .padding(.top, section.kind == sections.first?.kind ? DSSpacing.md : DSSpacing.sectionGap)
                .padding(.bottom, DSSpacing.sm)
                .chatListChrome()
            rows(section.chats, last: last)
        }
    }

    private func rows(_ chats: [SessionSummary], last: SessionID?) -> some View {
        ForEach(chats) { chat in
            row(chat, isUnread: !isArchive && readState.isUnread(chat), isLast: chat.id == last)
        }
    }

    private func row(_ chat: SessionSummary, isUnread: Bool, isLast: Bool) -> some View {
        Button {
            readState.markRead(chat)
            actions.navigator.open(.chat(chat.id))
        } label: {
            // Read again each minute, so the row moves on while it is on screen and nothing else changes: its age, an
            // archived chat's days left, and the label VoiceOver speaks, all from the same moment.
            TimelineView(.everyMinute) { _ in
                ChatRow(
                    content: isArchive
                        ? ChatRowContent(archived: chat, now: store.now())
                        : ChatRowContent(chat, isUnread: isUnread, now: store.now()))
            }
        }
        .listRowInsets(EdgeInsets())
        .listRowBackground(DSColor.background)
        .listRowSeparator(.hidden, edges: .top)
        .listRowSeparator(isLast ? .hidden : .visible, edges: .bottom)
        .listRowSeparatorTint(DSColor.separator)
        .alignmentGuide(.listRowSeparatorLeading) { _ in DSSpacing.chatTitleIndent }
        .alignmentGuide(.listRowSeparatorTrailing) { $0[.trailing] }
        .swipeActions(edge: .trailing) {
            archiveButton(chat).tint(DSColor.accent)
        }
        .contextMenu {
            if isUnread {
                Button { readState.markRead(chat) } label: {
                    Label { Text("Mark as read") } icon: { UnreadMenuDot() }
                }
            }
            Button("Rename", systemImage: "pencil") { renaming = ChatRename(chat.id, title: chat.title) }
            archiveButton(chat)
        } preview: {
            ChatPreviewCard(chat: chat, now: store.now())
        }
    }

    private func archiveButton(_ chat: SessionSummary) -> some View {
        Button(
            isArchive ? "Unarchive" : "Archive", systemImage: isArchive ? "square.and.arrow.up" : "archivebox"
        ) {
            Task { if isArchive { await actions.unarchive(chat.id) } else { await actions.archive(chat.id) } }
        }
        .disabled(!isArchive && chat.run.isWorking)
    }
}

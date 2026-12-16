import SwiftUI

/// The main list under the `All`, `Running` and `Needs you` chips: the offline banner, the sections,
/// their rows and the next page.
struct MainChatRows: View {
    let store: SessionListStore
    let readState: ReadState
    let actions: ChatActions
    let filter: ChatFilter
    let open: (SessionSummary) -> Void

    @Environment(Navigator.self) private var navigator

    var body: some View {
        switch store.chats.state {
        case .loading:
            PlaceholderChatRows()
        case .failed(let error):
            ListFailureRow(title: "Couldn't load chats", error: error) { await store.chats.refresh() }
        case .loaded:
            StaleListBanner(list: store.chats, now: store.now())
            if store.chats(matching: filter).isEmpty && !store.chats.hasMore {
                empty
            } else {
                sections
            }
            NextPageRow(list: store.chats)
        }
    }

    @ViewBuilder private var empty: some View {
        switch filter {
        case .all:
            EmptyListRow(systemImage: "message", title: "No chats yet", actionTitle: "New chat") {
                navigator.present(.newChat)
            }
        case .running:
            EmptyListRow(systemImage: "message", title: "Nothing running")
        case .needsYou:
            EmptyListRow(systemImage: "message", title: "Nothing needs you")
        }
    }

    private var sections: some View {
        let sections = store.chatSections(filter)
        let last = sections.last?.chats.last?.id
        return ForEach(sections) { section in
            ChatSectionRow(kind: section.kind, isFirst: section.kind == sections.first?.kind)
            ForEach(section.chats) { chat in
                row(chat, isLast: chat.id == last)
            }
        }
    }

    private func row(_ chat: SessionSummary, isLast: Bool) -> some View {
        let isUnread = readState.isUnread(chat)
        let content = ChatRowContent(chat, isUnread: isUnread, now: store.now())
        return ChatRowButton(content: content, isLast: isLast, now: store.now) { open(chat) }
            .swipeActions(edge: .trailing) {
                Button("Archive", systemImage: "archivebox") {
                    Task { await actions.archive(chat.id) }
                }
                .tint(DSColor.accent)
            }
            .contextMenu {
                if isUnread {
                    Button {
                        readState.markRead(chat)
                    } label: {
                        Label {
                            Text("Mark as read")
                        } icon: {
                            UnreadMenuDot()
                        }
                    }
                }
                Button("Rename", systemImage: "pencil") { actions.startRename(chat) }
                Button("Archive", systemImage: "archivebox") {
                    Task { await actions.archive(chat.id) }
                }
            } preview: {
                ChatPreviewCard(chat: chat, now: store.now())
            }
    }
}

/// The archived list: what happens to archived chats, then each with its countdown.
struct ArchivedChatRows: View {
    let store: SessionListStore
    let actions: ChatActions
    let open: (SessionSummary) -> Void

    var body: some View {
        switch store.archived.state {
        case .loading:
            PlaceholderChatRows()
        case .failed(let error):
            ListFailureRow(title: "Couldn't load archived chats", error: error) { await store.archived.refresh() }
        case .loaded(let chats):
            StaleListBanner(list: store.archived, now: store.now())
            Text("Archived chats are deleted for good \(SessionLimits.archiveRetentionDays) days after archiving.")
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textTertiary)
                .padding(.vertical, DSSpacing.xs)
                .padding(.leading, DSSpacing.screenMargin)
                .padding(.trailing, DSSpacing.md)
                .chatListChrome()
            if chats.isEmpty && !store.archived.hasMore {
                EmptyListRow(systemImage: "archivebox", title: "No archived chats")
            } else {
                ForEach(chats) { chat in
                    row(chat, isLast: chat.id == chats.last?.id)
                }
            }
            NextPageRow(list: store.archived)
        }
    }

    private func row(_ chat: SessionSummary, isLast: Bool) -> some View {
        ChatRowButton(content: ChatRowContent(archived: chat, now: store.now()), isLast: isLast, now: store.now) {
            open(chat)
        }
            .swipeActions(edge: .trailing) {
                Button("Unarchive", systemImage: "square.and.arrow.up") {
                    Task { await actions.unarchive(chat.id) }
                }
                .tint(DSColor.accent)
            }
            .contextMenu {
                Button("Rename", systemImage: "pencil") { actions.startRename(chat) }
                Button("Unarchive", systemImage: "square.and.arrow.up") {
                    Task { await actions.unarchive(chat.id) }
                }
            } preview: {
                ChatPreviewCard(chat: chat, now: store.now())
            }
    }
}

/// One chat as a tappable list row with the system's separator, inset to the title.
struct ChatRowButton: View {
    let content: ChatRowContent
    let isLast: Bool
    let now: () -> Date
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ChatRowLabel(content: content, now: now)
        }
        .listRowInsets(EdgeInsets())
        .listRowBackground(DSColor.background)
        .listRowSeparator(.hidden, edges: .top)
        .listRowSeparator(isLast ? .hidden : .visible, edges: .bottom)
        .listRowSeparatorTint(DSColor.separator)
        .alignmentGuide(.listRowSeparatorLeading) { _ in DSSpacing.chatTitleIndent }
        .alignmentGuide(.listRowSeparatorTrailing) { $0[.trailing] }
    }
}

/// The design system's chat row, filled from `ChatRowContent`.
struct ChatRowLabel: View {
    let content: ChatRowContent
    /// The list's clock, read again each minute so the row moves on while it is on screen and nothing else changes:
    /// its age, an archived chat's days left, and the label VoiceOver speaks, all from the same moment.
    let now: () -> Date

    var body: some View {
        TimelineView(.everyMinute) { _ in
            let content = content.at(now())
            DSChatListRow(
                title: content.title, preview: content.preview, previewTone: content.previewTone,
                statusTone: content.statusTone, isRunning: content.isRunning, isEmphasized: content.isEmphasized,
                relativeTime: content.time, repository: content.repository, showsSeparator: false
            )
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(content.accessibilityLabel)
        }
    }
}

import SwiftUI

/// The four chips above the Inbox.
nonisolated enum InboxFilter: String, CaseIterable {
    case all = "All"
    case needsYou = "Needs you"
    case unread = "Unread"
    case done = "Done"
}

/// What the Inbox shows under the selected chip, taken from what the stores hold.
nonisolated struct InboxContents: Equatable, Sendable {
    var requests: [InboxItem] = []
    /// Chats whose run finished or failed, newest first.
    var updates: [SessionSummary] = []
    /// Chats that changed since they were last opened on this phone.
    var unread: [SessionSummary] = []

    var isEmpty: Bool { requests.isEmpty && updates.isEmpty && unread.isEmpty }

    static func of(
        _ filter: InboxFilter,
        requests: [InboxItem],
        updates: [SessionSummary],
        chats: [SessionSummary],
        isUnread: (SessionSummary) -> Bool
    ) -> InboxContents {
        switch filter {
        case .all:
            InboxContents(requests: requests, updates: updates)
        case .needsYou:
            InboxContents(requests: requests)
        case .unread:
            InboxContents(unread: chats.filter(isUnread))
        case .done:
            InboxContents(updates: updates.filter { if case .completed = $0.run { true } else { false } })
        }
    }
}

/// Inbox: what waits on the person, as cards, and what has just happened, as rows. The chips narrow the list;
/// requests open their chat, with that request first in its dock, and `Decline` answers a secret request in place.
/// Loads on open when what it holds is old, on pull to refresh and when the app becomes active again, never on a timer.
struct InboxScreen: View {
    let store: SessionListStore
    let requests: InboxRequests
    let readState: ReadState

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var filter: InboxFilter = .all

    var body: some View {
        ScrollView {
            // Lazy, so a long list of updates builds only the rows on screen.
            LazyVStack(alignment: .leading, spacing: 0) {
                DSFilterChipBar {
                    ForEach(InboxFilter.allCases, id: \.self) { chip in
                        DSFilterChip(
                            title: chip.rawValue, count: chip == .needsYou ? requests.count : 0, countTone: .warning,
                            isSelected: filter == chip
                        ) {
                            filter = chip
                        }
                    }
                }

                if case .failed(let error) = requests.state {
                    ListFailureRow(title: "Can't load your inbox", error: error, retry: refresh)
                } else {
                    list
                }
            }
            .padding(.bottom, DSSpacing.sectionGap)
        }
        .scrollIndicators(.hidden)
        .refreshable { await refresh() }
        // Opening the tab and coming back to it. The app refreshes both when it becomes active again.
        .task {
            async let chats: Void = store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
            async let found: Void = requests.refresh(ifOlderThan: InboxRequests.refreshAfter)
            _ = await (chats, found)
        }
        .background(DSColor.background.ignoresSafeArea())
        .tabTitle("Inbox")
    }

    /// The rows are direct children of the lazy stack, so each is built only as it scrolls on screen. While the
    /// requests still load, the rows the chat list already holds show, and it counts open requests too, so the place
    /// of the cards is kept.
    @ViewBuilder private var list: some View {
        let contents = InboxContents.of(
            filter, requests: requests.items, updates: store.updates, chats: store.chats.rows,
            isUnread: { readState.isUnread($0) })
        let isLoading = if case .loading = requests.state { true } else { false }
        let awaitsRequests = isLoading && filter == .all && requests.count > 0

        if let failure = requests.failure {
            DSBannerCard(
                title: failure == .noAnswer ? "No connection. Showing the last list." : failure.sentence,
                style: .compact(systemImage: "wifi.slash")
            )
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
        }

        if awaitsRequests || !contents.requests.isEmpty {
            DSSectionHeader("Needs you")
                .padding(.top, DSSpacing.md)
            if awaitsRequests {
                spinner("Loading what needs you")
                    .padding(.top, DSSpacing.md)
            } else {
                cards(contents.requests)
            }
        } else if contents.isEmpty && isLoading {
            spinner("Loading your inbox")
                .padding(.top, DSSpacing.emptyStateTop)
        } else if contents.isEmpty {
            empty
        }

        if !contents.updates.isEmpty || !contents.unread.isEmpty {
            DSSectionHeader(filter == .done ? "Done" : "Updates")
                .padding(.top, awaitsRequests || !contents.requests.isEmpty ? DSSpacing.sectionGap : DSSpacing.md)
                .padding(.bottom, DSSpacing.sm)
            ForEach(contents.updates) { row($0) }
            ForEach(contents.unread) { row($0, isUnread: true) }
        }
    }

    private func spinner(_ label: String) -> some View {
        ProgressView()
            .tint(DSColor.accent)
            .frame(maxWidth: .infinity)
            .accessibilityLabel(label)
    }

    @ViewBuilder private var empty: some View {
        switch filter {
        case .all, .needsYou: EmptyListRow(systemImage: "tray", title: "Nothing needs you")
        case .unread: EmptyListRow(systemImage: "checkmark.circle", title: "You're all caught up")
        case .done: EmptyListRow(systemImage: "checkmark.circle", title: "Nothing finished yet")
        }
    }

    private func cards(_ items: [InboxItem]) -> some View {
        VStack(spacing: DSSpacing.md) {
            ForEach(items) { item in
                InboxRequestCard(
                    item: item, now: store.now, isDeclining: isDeclining(item),
                    onOpen: { open(item.session, focusing: item.id) },
                    onDecline: { Task { await decline(item) } }
                )
                .transition(.opacity)
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.md)
        .animation(DSMotion.adaptive(DSMotion.standard, reduceMotion: reduceMotion), value: items)
    }

    private func row(_ chat: SessionSummary, isUnread: Bool = false) -> some View {
        InboxUpdateRow(chat: chat, isUnread: isUnread, now: store.now) { open(chat) }
    }

    // MARK: Actions

    /// The requests and the chat list the other sections are made from, read together.
    private func refresh() async {
        async let chats: Void = store.chats.refresh()
        async let found: Void = requests.refresh()
        _ = await (chats, found)
    }

    /// Opening a chat means the person has seen it. It is pushed on this tab, so back returns here.
    private func open(_ chat: SessionSummary, focusing request: String? = nil) {
        readState.markRead(chat)
        navigator.open(chat: chat.id, focusing: request)
    }

    private func isDeclining(_ item: InboxItem) -> Bool {
        guard case .secret(let secret) = item.request else { return false }
        return requests.model(for: item.session.id).submission(for: secret.id) == .sending(.decline)
    }

    /// The chat's own request model sends it, so the dock and this card agree, and a decline that gets no answer is
    /// sent again unchanged.
    private func decline(_ item: InboxItem) async {
        guard case .secret(let secret) = item.request else { return }
        let model = requests.model(for: item.session.id)
        await model.declineSecret(secret)?.value
        if let message = model.submission(for: secret.id).errorMessage {
            navigator.refusal = Refusal(title: "Couldn't decline the request", message: message)
        }
    }
}

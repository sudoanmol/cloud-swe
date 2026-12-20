import SwiftUI

/// Inbox: what waits on the person, as cards, and what has just happened, as rows. The chips narrow the list;
/// requests open their chat, with that request first in its dock, and `Decline` answers a secret request in place.
/// Loads on open when what it holds is old, on pull to refresh and when the app becomes active again, never on a timer.
/// While the requests load, the rows the chat list already holds show.
struct InboxScreen: View {
    let store: SessionListStore
    let requests: InboxRequests
    let readState: ReadState

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var filter: InboxFilter = .all
    @State private var declineFailure: String?

    var body: some View {
        ScrollView {
            // Lazy, so a long list of updates builds only the rows on screen.
            LazyVStack(alignment: .leading, spacing: 0) {
                header

                switch requests.state {
                case .loading where !showsRowsWhileLoading:
                    loading
                case .failed(let error):
                    failed(error)
                case .loading, .loaded:
                    loaded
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
        .alert(
            "Couldn't decline the request",
            isPresented: Binding(get: { declineFailure != nil }, set: { if !$0 { declineFailure = nil } })
        ) {
            Button("OK", role: .cancel) { declineFailure = nil }
        } message: {
            if let declineFailure {
                Text(declineFailure)
            }
        }
    }

    // MARK: Header

    private var header: some View {
        DSFilterChipBar {
            ForEach(InboxFilter.allCases) { chip in
                DSFilterChip(
                    chip.title,
                    count: chip == .needsYou ? requests.count : nil,
                    countTone: .warning,
                    isSelected: filter == chip
                ) {
                    filter = chip
                }
            }
        }
    }

    // MARK: States

    private var loading: some View {
        ProgressView()
            .tint(DSColor.accent)
            .frame(maxWidth: .infinity)
            .padding(.top, DSSpacing.emptyStateTop)
            .accessibilityLabel("Loading your inbox")
    }

    private func failed(_ error: ServiceError) -> some View {
        DSEmptyStateView(
            systemImage: "exclamationmark.triangle",
            title: "Can't load your inbox",
            message: InboxFormat.serverMessage(for: error),
            actionTitle: "Try again"
        ) {
            Task { await refresh() }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, DSSpacing.emptyStateTop)
    }

    /// The requests are still loading: `Needs you` waits for them, the other chips show the chat list's rows.
    private var isLoadingRequests: Bool {
        if case .loading = requests.state { true } else { false }
    }

    private var showsRowsWhileLoading: Bool {
        filter != .needsYou && store.chats.state.value != nil
    }

    @ViewBuilder
    private var loaded: some View {
        let contents = InboxContents.of(
            filter,
            requests: requests.items,
            updates: store.updates,
            chats: store.chats.rows,
            isUnread: { readState.isUnread($0) }
        )

        if let failure = requests.failure {
            // The refresh that just failed left the last good list on screen: say so, and keep it.
            DSBannerCard(
                InboxFormat.serverMessage(for: failure) ?? "No connection. Showing the last list.",
                style: .compact(systemImage: "wifi.slash")
            )
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
        }

        // The chat list counts open requests too, so the section's place is kept while its cards load.
        let awaitsRequests = isLoadingRequests && filter == .all && requests.count > 0
        if contents.isEmpty && !awaitsRequests {
            if isLoadingRequests { loading } else { empty }
        } else {
            // The rows stay direct children of the lazy stack, so each is built only as it scrolls on screen.
            let showsRequests = awaitsRequests || !contents.requests.isEmpty
            if awaitsRequests {
                loadingRequestsSection
                    .padding(.top, DSSpacing.md)
            } else if !contents.requests.isEmpty {
                requestsSection(contents.requests)
                    .padding(.top, DSSpacing.md)
            }
            if !contents.updates.isEmpty || !contents.unread.isEmpty {
                rowsSection(contents, top: showsRequests ? DSSpacing.sectionGap : DSSpacing.md)
            }
        }
    }

    private var empty: some View {
        DSEmptyStateView(systemImage: emptySystemImage, title: emptyTitle)
        .frame(maxWidth: .infinity)
        .padding(.top, DSSpacing.emptyStateTop)
    }

    private var emptySystemImage: String {
        switch filter {
        case .all, .needsYou: "tray"
        case .unread, .done: "checkmark.circle"
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .all, .needsYou: "Nothing needs you"
        case .unread: "You're all caught up"
        case .done: "Nothing finished yet"
        }
    }

    // MARK: Sections

    private func requestsSection(_ requests: [InboxItem]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionHeader("Needs you")

            VStack(spacing: DSSpacing.md) {
                ForEach(requests) { item in
                    InboxRequestCard(
                        item: item,
                        now: store.now,
                        isDeclining: isDeclining(item),
                        onOpen: { open(item.session, focusing: item.id) },
                        onDecline: { decline(item) }
                    )
                    .transition(.opacity)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
            .animation(DSMotion.adaptive(DSMotion.standard, reduceMotion: reduceMotion), value: requests)
        }
    }

    private var loadingRequestsSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionHeader("Needs you")
            ProgressView()
                .tint(DSColor.accent)
                .frame(maxWidth: .infinity)
                .padding(.top, DSSpacing.md)
                .accessibilityLabel("Loading what needs you")
        }
    }

    @ViewBuilder
    private func rowsSection(_ contents: InboxContents, top: CGFloat) -> some View {
        sectionHeader(filter == .done ? "Done" : "Updates")
            .padding(.top, top)
            .padding(.bottom, DSSpacing.sm)
        ForEach(contents.updates) { update in
            InboxUpdateRow(update: update, now: store.now) { open(update.chat) }
        }
        ForEach(contents.unread) { chat in
            InboxUpdateRow(update: .unread(chat), now: store.now) { open(chat) }
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        DSSectionHeader(title)
    }

    // MARK: Actions

    /// The requests and the chat list the other sections are made from, read together.
    private func refresh() async {
        async let chats: Void = store.chats.refresh()
        async let found: Void = requests.refresh()
        _ = await (chats, found)
    }

    /// Every way into a chat from the inbox marks it read first, as opening it means the person has seen it. The chat
    /// is pushed on this tab, so back returns here.
    private func open(_ chat: SessionSummary, focusing request: String? = nil) {
        readState.markRead(chat)
        navigator.open(chat: chat.id, focusing: request)
    }

    private func isDeclining(_ item: InboxItem) -> Bool {
        guard case .secret(let secret) = item.request else { return false }
        return requests.model(for: item.session.id).submission(for: secret.id).isSending
    }

    private func decline(_ item: InboxItem) {
        guard case .secret(let secret) = item.request else { return }
        // The chat's own request model sends it, so the dock and this card agree, and a decline that gets no answer
        // is sent again unchanged.
        let model = requests.model(for: item.session.id)
        guard let sending = model.declineSecret(secret) else { return }
        Task {
            await sending.value
            if let error = model.submission(for: secret.id).errorMessage {
                declineFailure = error
            }
        }
    }
}

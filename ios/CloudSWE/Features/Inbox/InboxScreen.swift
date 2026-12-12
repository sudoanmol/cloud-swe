import SwiftUI

/// 03 Inbox: what waits on the person, as cards, and what has just happened, as rows. The chips narrow the list;
/// requests open their chat, with that request first in its dock, and `Decline` answers a secret request in place.
/// Loads on open, on pull to refresh and when the app becomes active again, never on a timer.
struct InboxScreen: View {
    let store: SessionListStore
    let requests: InboxRequests
    let readState: ReadState

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var filter: InboxFilter = .all
    @State private var declining: SecretRequestID?
    @State private var declineFailure: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header

                switch requests.state {
                case .loading:
                    loading
                case .failed(let error):
                    failed(error)
                case .loaded:
                    loaded
                }
            }
            .padding(.bottom, DSSpacing.sectionGap)
        }
        .scrollIndicators(.hidden)
        .refreshable { await refresh() }
        .task { await refresh() }
        .onChange(of: scenePhase) { _, phase in
            // The app shell refreshes the requests; the rows under them come from the chat list.
            if phase == .active, navigator.tab == .inbox { Task { await store.chats.refresh() } }
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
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
        VStack(alignment: .leading, spacing: DSSpacing.ml) {
            Text("Inbox")
                .dsScreenTitleStyle()
                .accessibilityAddTraits(.isHeader)
                .padding(.horizontal, DSSpacing.contentMargin)

            ScrollView(.horizontal) {
                HStack(spacing: DSSpacing.sm) {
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
                .padding(.horizontal, DSSpacing.contentMargin)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
        .padding(.top, 54)
    }

    // MARK: States

    private var loading: some View {
        ProgressView()
            .tint(DSColor.accent)
            .frame(maxWidth: .infinity)
            .padding(.top, 120)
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
        .padding(.top, 96)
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

        if contents.isEmpty {
            empty
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if !contents.requests.isEmpty {
                    requestsSection(contents.requests)
                }
                if !contents.updates.isEmpty || !contents.unread.isEmpty {
                    rowsSection(contents)
                        .padding(.top, contents.requests.isEmpty ? 0 : 22)
                }
            }
            .padding(.top, DSSpacing.xl)
        }
    }

    private var empty: some View {
        DSEmptyStateView(systemImage: emptySystemImage, title: emptyTitle)
        .frame(maxWidth: .infinity)
        .padding(.top, 96)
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

            VStack(spacing: DSSpacing.ms) {
                ForEach(requests) { item in
                    InboxRequestCard(
                        item: item,
                        now: store.now(),
                        isDeclining: declining == secretID(of: item),
                        onOpen: { open(item.session, focusing: item.id) },
                        onDecline: { decline(item) }
                    )
                    .transition(.opacity)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.ms)
            .animation(DSMotion.adaptive(DSMotion.standard, reduceMotion: reduceMotion), value: requests)
        }
    }

    private func rowsSection(_ contents: InboxContents) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionHeader(filter == .done ? "Done" : "Updates")
                .padding(.bottom, DSSpacing.xs)

            ForEach(contents.updates) { update in
                InboxUpdateRow(update: update, now: store.now()) { open(update.chat) }
            }
            ForEach(contents.unread) { chat in
                InboxUpdateRow(update: .unread(chat), now: store.now()) { open(chat) }
            }
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        DSSectionHeader(title, alignment: .flush)
            .padding(.leading, DSSpacing.contentMargin)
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

    private func secretID(of item: InboxItem) -> SecretRequestID? {
        if case .secret(let secret) = item.request { secret.id } else { nil }
    }

    private func decline(_ item: InboxItem) {
        guard case .secret(let secret) = item.request else { return }
        // The chat's own request model sends it, so the dock and this card agree, and a decline that gets no answer
        // is sent again unchanged.
        let model = requests.model(for: item.session.id)
        guard let sending = model.declineSecret(secret) else { return }
        declining = secret.id
        Task {
            await sending.value
            declining = nil
            declineFailure = model.submission(for: secret.id).errorMessage
        }
    }
}

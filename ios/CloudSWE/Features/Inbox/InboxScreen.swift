import SwiftUI

/// 03 Inbox: what waits on the person, as cards, and what has just happened, as rows. The chips narrow the list;
/// requests open their chat and `Decline` answers a secret request in place. Loads on open and on pull to refresh,
/// never on a timer.
struct InboxScreen: View {
    let store: SessionListStore
    let readState: ReadState

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var filter: InboxFilter = .all
    @State private var declining: SecretRequestID?
    @State private var declineFailure: ServiceError?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header

                switch store.inbox.state {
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
        .refreshable { await store.inbox.refresh() }
        .task { await store.inbox.refresh() }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .alert(
            "Couldn't decline the request",
            isPresented: Binding(get: { declineFailure != nil }, set: { if !$0 { declineFailure = nil } })
        ) {
            Button("OK", role: .cancel) { declineFailure = nil }
        } message: {
            if let declineFailure, let message = InboxFormat.serverMessage(for: declineFailure) {
                Text(message)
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
                            count: chip == .needsYou ? store.openRequestCount : nil,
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
        InboxNotice(
            systemImage: "exclamationmark.triangle",
            title: "Can't load your inbox",
            message: InboxFormat.serverMessage(for: error),
            actionTitle: "Try again"
        ) {
            Task { await store.inbox.refresh() }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 96)
    }

    @ViewBuilder
    private var loaded: some View {
        let contents = InboxContents.of(
            filter,
            requests: store.inbox.rows,
            updates: store.updates,
            chats: store.chats.rows,
            isUnread: { readState.isUnread($0) }
        )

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
        InboxNotice(
            systemImage: emptySystemImage,
            title: emptyTitle,
            message: emptyMessage
        )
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

    /// Only the board's own sentence for 03b. The undrawn chips get no line of their own: it would only restate the
    /// list that is already empty.
    private var emptyMessage: String? {
        switch filter {
        case .all, .needsYou: "Questions and secret requests from your agents show up here."
        case .unread, .done: nil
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
                        onOpen: { open(item.session) },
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

    /// Every way into a chat from the inbox marks it read first, as opening it means the person has seen it.
    private func open(_ chat: SessionSummary) {
        readState.markRead(chat)
        navigator.show(chat: chat.id)
    }

    private func secretID(of item: InboxItem) -> SecretRequestID? {
        if case .secret(let secret) = item.request { secret.id } else { nil }
    }

    private func decline(_ item: InboxItem) {
        guard case .secret(let secret) = item.request else { return }
        declining = secret.id
        Task {
            defer { declining = nil }
            do {
                try await store.answerSecretRequest(secret.id, in: item.session.id, .decline)
            } catch is CancellationError {
            } catch {
                declineFailure = ServiceError(thrown: error)
            }
        }
    }
}

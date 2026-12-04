import SwiftUI

extension View {
    /// A list row that is part of the screen, not a chat: no insets, separators or fill of its own.
    func chatListChrome() -> some View {
        frame(maxWidth: .infinity, alignment: .leading)
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }
}

/// The filter chips under the title. They scroll sideways when large text makes them wider than the screen.
struct ChatChipsRow: View {
    @Binding var selection: ChatChip
    let runningCount: Int

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: DSSpacing.sm) {
                ForEach(ChatChip.allCases, id: \.self) { chip in
                    DSFilterChip(
                        chip.title, count: chip == .running ? runningCount : nil, isSelected: chip == selection
                    ) {
                        selection = chip
                    }
                }
            }
            .padding(.horizontal, DSSpacing.contentMargin)
        }
        .scrollIndicators(.hidden)
        // Buttons in a row would otherwise take the row's tap.
        .buttonStyle(.borderless)
        .chatListChrome()
    }
}

/// `Active`, `Today` and `Earlier`.
struct ChatSectionRow: View {
    let kind: ChatSection.Kind
    let isFirst: Bool

    var body: some View {
        DSSectionHeader(title, alignment: .chatList)
            .padding(.top, isFirst ? DSSpacing.xxs : ChatsMetrics.sectionTop)
            .padding(.bottom, DSSpacing.xxs)
            .chatListChrome()
    }

    private var title: String {
        switch kind {
        case .active: "Active"
        case .today: "Today"
        case .earlier: "Earlier"
        }
    }
}

/// Why the rows on screen are old: no connection (04g), or a fetch the server refused.
struct StaleListBanner: View {
    let list: RemoteList<SessionSummary>
    let now: Date

    var body: some View {
        if let failure = list.failure {
            banner(failure)
                .padding(.horizontal, DSSpacing.contentMargin)
                .padding(.vertical, DSSpacing.xs)
                .chatListChrome()
        }
    }

    private func banner(_ failure: ServiceError) -> DSBannerCard {
        guard failure == .noAnswer else {
            return DSBannerCard(ChatText.failure(failure), style: .error(systemImage: "exclamationmark.triangle"))
        }
        return DSBannerCard(ChatText.offline(since: list.loadedAt, now: now), style: .compact(systemImage: "wifi.slash"))
    }
}

/// An empty list, said in the middle of the screen under the chips (04f). The title says it; only a failure adds a
/// message.
struct EmptyListRow: View {
    let systemImage: String
    let title: String
    var message: String?
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        DSEmptyStateView(
            systemImage: systemImage, title: title, message: message, actionTitle: actionTitle, action: action
        )
        .buttonStyle(.borderless)
        .frame(maxWidth: .infinity)
        .padding(.top, ChatsMetrics.emptyTop)
        .chatListChrome()
    }
}

/// A first load that failed: the server's message and a way to try again.
struct ListFailureRow: View {
    let title: String
    let error: ServiceError
    let retry: () async -> Void

    var body: some View {
        EmptyListRow(
            systemImage: "exclamationmark.triangle", title: title, message: ChatText.failure(error),
            actionTitle: "Try again"
        ) {
            Task { await retry() }
        }
    }
}

/// Redacted rows while the first page is on its way.
struct PlaceholderChatRows: View {
    var body: some View {
        ForEach(0..<ChatsMetrics.placeholderRows, id: \.self) { index in
            DSChatListRow(
                title: "Loading the title of a chat", preview: "Loading its newest message here",
                relativeTime: "1m", repository: "repository", showsSeparator: false
            )
            .redacted(reason: .placeholder)
            .accessibilityHidden(index > 0)
            .accessibilityLabel("Loading chats")
            .chatListChrome()
        }
    }
}

/// The end of a list that has more: it loads the next page as it comes into view, and offers to try again when that
/// failed.
struct NextPageRow<Row: Identifiable & Sendable>: View {
    let list: RemoteList<Row>

    var body: some View {
        if list.hasMore {
            Group {
                if list.failure != nil && !list.isLoadingMore {
                    DSSecondaryButton("Try again", style: .outlined) {
                        Task { await list.loadMore() }
                    }
                    .buttonStyle(.borderless)
                } else {
                    ProgressView()
                        .accessibilityLabel("Loading more chats")
                        .task(id: list.rows.count) { await list.loadMore() }
                }
            }
            .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
            .chatListChrome()
        }
    }
}

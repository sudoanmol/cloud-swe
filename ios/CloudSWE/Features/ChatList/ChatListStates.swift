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

/// Why the rows on screen are old: no connection, or a fetch the server refused.
struct StaleListBanner: View {
    let list: RemoteList<SessionSummary>
    let now: Date

    var body: some View {
        if let failure = list.failure {
            DSBannerCard(
                title: list.isOffline ? ChatText.offline(since: list.loadedAt, now: now) : failure.sentence,
                style: list.isOffline
                    ? .compact(systemImage: "wifi.slash") : .error(systemImage: "exclamationmark.triangle")
            )
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.vertical, DSSpacing.xs)
            .chatListChrome()
        }
    }
}

/// An empty list, said in the middle of the screen under the chips. The title says it; only a failure adds a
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
        .padding(.top, DSSpacing.emptyStateTop)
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
            systemImage: "exclamationmark.triangle", title: title, message: error.sentence,
            actionTitle: "Try again"
        ) {
            Task { await retry() }
        }
    }
}

/// Redacted rows while the first page is on its way.
struct PlaceholderChatRows: View {
    var body: some View {
        ForEach(0..<6, id: \.self) { index in
            ChatRow(
                content: ChatRowContent(
                    title: "Loading the title of a chat", preview: "Loading its newest message here", time: "1m",
                    repository: "repository", accessibilityLabel: "Loading chats")
            )
            .redacted(reason: .placeholder)
            .accessibilityHidden(index > 0)
            .chatListChrome()
        }
    }
}

/// The end of a list that has more: it loads the next page as it comes into view, and offers to try again when that
/// failed.
struct NextPageRow<Row: Identifiable & Sendable & Equatable>: View {
    let list: RemoteList<Row>

    var body: some View {
        if list.hasMore {
            Group {
                if list.failure != nil && !list.isLoadingMore {
                    DSSecondaryButton(title: "Try again", style: .outlined) {
                        Task { await list.loadMore() }
                    }
                    .buttonStyle(.borderless)
                } else {
                    ProgressView()
                        .accessibilityLabel("Loading more chats")
                        // Each page moves the cursor, so the next one is read while this row is still in view, also
                        // after a page that brought no new row.
                        .task(id: list.nextCursor) { await list.loadMore() }
                }
            }
            .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
            .chatListChrome()
        }
    }
}

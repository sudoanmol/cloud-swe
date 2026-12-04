import SwiftUI

// The states of a read of the sandbox, shared by Changes and Files; nothing here knows either screen. Each fills the
// space it is given and scrolls, so `.refreshable` on it pulls to refresh.

/// A state in the middle of the space under a screen's header, a little above its centre as the board draws it.
struct SandboxReadPage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        GeometryReader { space in
            ScrollView {
                content
                    .padding(.bottom, DSSpacing.xxl * 3)
                    .frame(maxWidth: .infinity, minHeight: space.size.height)
            }
        }
    }
}

/// A read on its way. It wakes a sleeping sandbox, which takes a few seconds (18c, 19c). A running sandbox answers at
/// once and a deleted one refuses at once, so those get only a spinner.
struct SandboxReadingView: View {
    let workspace: Open<Workspace.State>

    var body: some View {
        SandboxReadPage {
            if Self.wakes(workspace) {
                DSEmptyStateView(systemImage: "moon", title: "Waking the sandbox…")
                    .symbolEffect(.pulse)
            } else {
                ProgressView()
                    .accessibilityLabel("Loading")
            }
        }
    }

    static func wakes(_ workspace: Open<Workspace.State>) -> Bool {
        workspace.known != .running && workspace.known != .deleted
    }
}

/// A read that failed: a deleted sandbox (18f), too many running ones (18g), or anything else. The message is the
/// server's. A deleted sandbox offers no "Try again": a read never brings it back, a message does.
struct SandboxReadFailedView: View {
    let error: ServiceError
    /// The headline for a failure that has none of its own, such as "Couldn’t load changes".
    let title: String
    let retry: () -> Void

    var body: some View {
        SandboxReadPage {
            switch error.code {
            case .sandboxDeleted:
                DSEmptyStateView(systemImage: "trash", title: "The sandbox was deleted", message: message)
            case .sandboxLimitReached:
                retryable("moon", "Can’t wake the sandbox yet")
            case .sandboxUnreachable:
                retryable("exclamationmark.triangle", "Couldn’t reach the sandbox")
            default:
                retryable("exclamationmark.triangle", title)
            }
        }
    }

    private var message: String { Self.message(for: error) }

    private func retryable(_ systemImage: String, _ title: String) -> some View {
        DSEmptyStateView(
            systemImage: systemImage, title: title, message: message, actionTitle: "Try again", action: retry
        )
    }

    /// What to say about a failed read.
    static func message(for error: ServiceError) -> String {
        switch error {
        case .api(_, let message, _): message
        case .noAnswer: "There was no answer. Check your connection and try again."
        case .signedOut: "You’re signed out. Sign in again."
        case .badAnswer: "The server’s answer couldn’t be read. Try again."
        }
    }
}

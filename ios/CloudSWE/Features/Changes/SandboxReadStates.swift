import SwiftUI

/// Centered waking state shown while a read wakes a sleeping sandbox (18c, 19c).
/// Shared with Files after merge; carries no dependency on Changes.
struct SandboxWakingView: View {
    init() {}

    var body: some View {
        DSEmptyStateView(
            isLoading: true,
            title: "Waking the sandbox\u{2026}"
        )
    }
}

/// Centered error state when the sandbox was deleted after a long sleep (18f).
/// A read never brings a deleted sandbox back; sending a message starts a new one.
struct SandboxDeletedView: View {
    let message: String

    init(
        message: String =
            "This session's sandbox was deleted after a long time asleep. Send a message to start a new one."
    ) {
        self.message = message
    }

    var body: some View {
        DSEmptyStateView(
            systemImage: "trash",
            title: "The sandbox was deleted",
            message: message
        )
    }
}

/// Centered error state when waking a sleeping sandbox hits the account's running sandbox limit (18g).
struct SandboxLimitView: View {
    let message: String
    let onRetry: () -> Void

    init(message: String, onRetry: @escaping () -> Void) {
        self.message = message
        self.onRetry = onRetry
    }

    var body: some View {
        DSEmptyStateView(
            systemImage: "moon",
            title: "Can\u{2019}t wake the sandbox yet",
            message: message,
            actionTitle: "Try again",
            action: onRetry
        )
    }
}

/// Centered error state for any other failed sandbox read (`sandbox_unreachable`, network loss, missing ref/repo).
struct SandboxReadFailureView: View {
    let title: String
    let message: String
    let onRetry: () -> Void

    init(title: String, message: String, onRetry: @escaping () -> Void) {
        self.title = title
        self.message = message
        self.onRetry = onRetry
    }

    var body: some View {
        DSEmptyStateView(
            systemImage: "exclamationmark.triangle",
            title: title,
            message: message,
            actionTitle: "Try again",
            action: onRetry
        )
    }
}

/// Routes a sandbox read error (`sandbox_deleted`, `sandbox_limit_reached`, `sandbox_unreachable`, or general)
/// to its matching shared state view.
struct SandboxReadErrorView: View {
    let error: ServiceError
    let fallbackTitle: String
    let onRetry: () -> Void

    init(error: ServiceError, fallbackTitle: String = "Couldn\u{2019}t load sandbox", onRetry: @escaping () -> Void) {
        self.error = error
        self.fallbackTitle = fallbackTitle
        self.onRetry = onRetry
    }

    var body: some View {
        switch error.code {
        case .sandboxDeleted:
            SandboxDeletedView(message: errorMessage)
        case .sandboxLimitReached:
            SandboxLimitView(message: errorMessage, onRetry: onRetry)
        case .sandboxUnreachable:
            SandboxReadFailureView(
                title: "Couldn\u{2019}t reach the sandbox",
                message: errorMessage,
                onRetry: onRetry
            )
        default:
            SandboxReadFailureView(
                title: fallbackTitle,
                message: errorMessage,
                onRetry: onRetry
            )
        }
    }

    private var errorMessage: String {
        switch error {
        case .api(_, let message, _): message
        case .noAnswer: "There was no answer. Check your connection and try again."
        case .signedOut: "You\u{2019}re signed out. Sign in again."
        case .badAnswer: "The server\u{2019}s answer couldn\u{2019}t be read. Try again."
        }
    }
}

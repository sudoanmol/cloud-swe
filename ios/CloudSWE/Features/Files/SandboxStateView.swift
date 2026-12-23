import SwiftUI

/// What a screen shows before a read of the sandbox has anything: loading, waking the sandbox, or why it failed. Files
/// and Changes both draw it, so a sleeping, deleted or busy sandbox looks the same on either.
struct SandboxStateView: View {
    let state: SandboxReadState
    /// The title of a failure that isn't about the sandbox itself: "Couldn't load this folder".
    let failureTitle: String
    /// The title when what was asked for isn't there: "This file isn't in the sandbox".
    let missingTitle: String
    let retry: () async -> Void

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder private var content: some View {
        switch state {
        case .loading(waking: true):
            DSEmptyStateView(systemImage: "moon", title: "Waking the sandbox…")
                .symbolEffect(.pulse)
        case .loading(waking: false):
            ProgressView()
                .tint(DSColor.accent)
                .accessibilityLabel("Loading")
        case .failed(let error):
            switch SandboxFailure(error) {
            case .deleted: failure("trash", "The sandbox was deleted", error, canRetry: false)
            case .limit: failure("moon", "Can’t wake the sandbox yet", error)
            case .unreachable: failure("exclamationmark.triangle", "Couldn’t reach the sandbox", error)
            case .notFound: failure("questionmark.folder", missingTitle, error, canRetry: false)
            case .other: failure("exclamationmark.triangle", failureTitle, error)
            }
        }
    }

    private func failure(
        _ systemImage: String, _ title: String, _ error: ServiceError, canRetry: Bool = true
    ) -> some View {
        DSEmptyStateView(
            systemImage: systemImage, title: title, message: error.sentence, actionTitle: canRetry ? "Try again" : nil,
            action: { Task { await retry() } })
    }
}

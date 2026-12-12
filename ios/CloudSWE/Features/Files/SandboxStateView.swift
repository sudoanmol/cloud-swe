import SwiftUI

/// The state a read of the sandbox shows before it has anything: loading, waking the sandbox (18c, 19c), and why it
/// failed (18f, 18g and the rest). Files and Changes both draw it, so a sleeping, deleted or busy sandbox looks the same
/// on either.
struct SandboxStateView: View {
    enum Kind: Equatable {
        case loading(waking: Bool)
        case failed(SandboxFailure)
    }

    let kind: Kind
    /// The title of a failure that isn't about the sandbox itself: "Couldn't load this folder".
    let failureTitle: String
    /// The title when what was asked for isn't there: "This file isn't in the sandbox".
    var missingTitle = "Not found"
    /// False inside a `SandboxReadPage`, which places the state itself.
    var fillsSpace = true
    let retry: () -> Void

    var body: some View {
        if fillsSpace {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.bottom, DSSpacing.sectionGap)
        } else {
            content
        }
    }

    @ViewBuilder private var content: some View {
        switch kind {
        case .loading(waking: true):
            DSEmptyStateView(systemImage: "moon", title: "Waking the sandbox…")
                .symbolEffect(.pulse)
        case .loading(waking: false):
            ProgressView()
                .tint(DSColor.accent)
                .accessibilityLabel("Loading")
        case .failed(.deleted(let message)):
            DSEmptyStateView(systemImage: "trash", title: "The sandbox was deleted", message: message)
        case .failed(.limit(let message)):
            retryable("moon", "Can’t wake the sandbox yet", message)
        case .failed(.unreachable(let message)):
            retryable("exclamationmark.triangle", "Couldn’t reach the sandbox", message)
        case .failed(.notFound(let message)):
            DSEmptyStateView(systemImage: "questionmark.folder", title: missingTitle, message: message)
        case .failed(.other(let message)):
            retryable("exclamationmark.triangle", failureTitle, message)
        }
    }

    private func retryable(_ systemImage: String, _ title: String, _ message: String) -> some View {
        DSEmptyStateView(
            systemImage: systemImage, title: title, message: message, actionTitle: "Try again", action: retry)
    }
}

extension SandboxStateView {
    /// The state for a read that has nothing to show, or nil once it has a value.
    init?<Value>(
        _ phase: SandboxPhase<Value>, failureTitle: String, missingTitle: String = "Not found",
        retry: @escaping () -> Void
    ) {
        switch phase {
        case .loading(let waking):
            self.init(kind: .loading(waking: waking), failureTitle: failureTitle, missingTitle: missingTitle, retry: retry)
        case .failed(let failure):
            self.init(kind: .failed(failure), failureTitle: failureTitle, missingTitle: missingTitle, retry: retry)
        case .loaded:
            return nil
        }
    }
}

/// A state in the middle of the space under a screen's header, a little above its centre as the board draws it. It
/// scrolls, so `.refreshable` on it pulls to refresh.
struct SandboxReadPage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        GeometryReader { space in
            ScrollView {
                content
                    .padding(.bottom, DSSpacing.emptyStateTop)
                    .frame(maxWidth: .infinity, minHeight: space.size.height)
            }
        }
    }
}

import SwiftUI

/// The centred state a sandbox read shows before it has anything: loading, waking the sandbox (19c), and the failures.
/// The Changes screens draw the same states (18c, 18f, 18g); the two are folded together once both are merged.
struct SandboxStateView: View {
    enum Kind: Equatable {
        case loading(waking: Bool)
        case failed(SandboxFailure)
    }

    let kind: Kind
    /// The title of a failure that isn't about the sandbox itself: "Couldn't load this folder".
    let failureTitle: String
    let retry: () -> Void

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.bottom, DSSpacing.sectionGap)
    }

    @ViewBuilder private var content: some View {
        switch kind {
        case .loading(waking: true):
            DSEmptyStateView(systemImage: "moon", title: "Waking the sandbox…")
        case .loading(waking: false):
            ProgressView()
                .tint(DSColor.accent)
                .accessibilityLabel("Loading")
        case .failed(.deleted(let message)):
            DSEmptyStateView(systemImage: "trash", title: "The sandbox was deleted", message: message)
        case .failed(.limit(let message)):
            DSEmptyStateView(
                systemImage: "moon", title: "Can’t wake the sandbox yet", message: message, actionTitle: "Try again",
                action: retry)
        case .failed(.other(let message)):
            DSEmptyStateView(
                systemImage: "exclamationmark.triangle", title: failureTitle, message: message, actionTitle: "Try again",
                action: retry)
        }
    }
}

extension SandboxStateView {
    /// The state for a read that has nothing to show, or nil once it has a value.
    init?<Value>(_ phase: SandboxPhase<Value>, failureTitle: String, retry: @escaping () -> Void) {
        switch phase {
        case .loading(let waking): self.init(kind: .loading(waking: waking), failureTitle: failureTitle, retry: retry)
        case .failed(let failure): self.init(kind: .failed(failure), failureTitle: failureTitle, retry: retry)
        case .loaded: return nil
        }
    }
}

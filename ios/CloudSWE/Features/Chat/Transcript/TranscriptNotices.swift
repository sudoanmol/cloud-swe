import SwiftUI

/// The line under a turn that is still going: thinking, stopping, retrying, summarising, checking or waiting.
struct StatusLineView: View {
    let line: TranscriptRow.StatusLine
    let clock: () -> Date

    var body: some View {
        switch line {
        case .thinking:
            live("Thinking")
        case .stopping:
            live("Stopping…")
        case .checking:
            live("Checking the sandbox…")
        case .waiting(let reason):
            switch reason.known {
            case .subagents: live("Waiting for its subagents")
            case .command: live("Waiting for a command")
            case nil: live("Waiting")
            }
        case .compacting:
            live("Summarising earlier messages to make room")
        case .retrying(let code, let at):
            HStack(spacing: DSSpacing.sm) {
                DSSymbol(name: "clock", size: 16, weight: .medium)
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    Text(retryText(code, seconds: Int(at.timeIntervalSince(clock()).rounded(.up))))
                        .font(DSType.detail)
                        .monospacedDigit()
                }
            }
            .foregroundStyle(DSColor.statusNeedsYouText)
            .accessibilityElement(children: .combine)
        }
    }

    /// Work under way, in the quiet colour of the work rows, under the sweeping highlight.
    private func live(_ text: String) -> some View {
        Text(text)
            .font(DSType.detail)
            .foregroundStyle(DSColor.textSecondary)
            .dsShimmer()
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func retryText(_ code: Open<RunFailureCode>, seconds: Int) -> String {
        let reason =
            switch code.known {
            case .rateLimited: "Rate limited."
            case .overloaded: "The model is busy."
            default: "The model request failed."
            }
        return seconds > 0 ? "\(reason) Trying again in \(TranscriptFormat.countdown(seconds))" : "\(reason) Trying again…"
    }
}

/// Why the last run stopped, and what to do next.
struct FailureBlock: View {
    /// The icon's column: the message and the buttons start past it, under the title.
    private static let iconWidth: CGFloat = 18

    let failure: TranscriptRow.RunFailure
    let actions: TranscriptActions

    var body: some View {
        let (title, message) = words
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                DSSymbol(name: "exclamationmark.circle", size: 17, weight: .medium, tint: DSColor.statusError)
                    .frame(width: Self.iconWidth)
                Text(title)
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
            }
            if let message {
                Text(message)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineSpacing(3)
                    .padding(.leading, Self.iconWidth + DSSpacing.sm)
            }
            HStack(spacing: DSSpacing.sm) { buttons }
                .padding(.leading, Self.iconWidth + DSSpacing.sm)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The title, and what it and the buttons don't already say.
    private var words: (title: String, message: String?) {
        switch failure {
        case .transient(let message): ("The run stopped", message)
        case .key: ("The API key was rejected", nil)
        case .refused:
            (
                "The model declined this request",
                "The blocked message stays in this chat, so trying again may be declined too."
            )
        }
    }

    @ViewBuilder private var buttons: some View {
        switch failure {
        case .transient:
            tryAgain
        case .key:
            DSPrimaryButton(title: "Update key", size: .compact, action: actions.updateKey)
            tryAgain
        case .refused:
            DSSecondaryButton(title: "New chat", style: .outlined, action: actions.newChat)
            Button(action: actions.retry) {
                Text("Try again")
                    .font(DSType.detailStrong)
                    .foregroundStyle(DSColor.accentText)
                    .padding(.horizontal, DSSpacing.md)
                    .frame(minHeight: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    private var tryAgain: some View {
        DSSecondaryButton(title: "Try again", systemImage: "arrow.clockwise", style: .outlined, action: actions.retry)
    }
}

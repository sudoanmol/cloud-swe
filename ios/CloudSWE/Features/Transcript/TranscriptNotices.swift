import SwiftUI

/// The line under a turn that is still going: working, retrying, summarising, checking or starting.
struct StatusLineView: View {
    let line: TranscriptRow.StatusLine
    let now: Date

    var body: some View {
        switch line {
        case .working(let since):
            accentText("Working for \(TranscriptFormat.duration(Int(now.timeIntervalSince(since))))")
        case .stopping:
            accentText("Stopping…")
        case .checking:
            accentText("Checking the sandbox…")
        case .starting:
            accentText("Starting the sandbox…")
        case .compacting:
            HStack(spacing: DSSpacing.ms) {
                ArcSpinner(size: 16)
                Text("Summarising earlier messages to make room")
                    .font(DSType.subheadlineMedium)
                    .foregroundStyle(DSColor.accentText)
            }
            .accessibilityElement(children: .combine)
        case .retrying(let code, let at):
            HStack(spacing: DSSpacing.ms) {
                Image(systemName: "clock")
                    .font(.system(size: 16, weight: .medium))
                    .accessibilityHidden(true)
                Text(retryText(code, seconds: Int(at.timeIntervalSince(now).rounded(.up))))
                    .font(DSType.subheadline)
                    .monospacedDigit()
            }
            .foregroundStyle(DSColor.statusNeedsYouText)
            .accessibilityElement(children: .combine)
        }
    }

    private func accentText(_ text: String) -> some View {
        Text(text)
            .font(DSType.captionMedium)
            .foregroundStyle(DSColor.accentText)
            .monospacedDigit()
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

/// 13e, 13f, 13g: why the last run stopped, and what to do next.
struct FailureBlock: View {
    let failure: TranscriptRow.RunFailure
    let actions: TranscriptActions

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                Image(systemName: "exclamationmark.circle")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(DSColor.statusError)
                    .frame(width: 18)
                    .accessibilityHidden(true)
                Text(title)
                    .font(DSType.bodySemibold)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
            }
            Text(message)
                .font(DSType.subheadline)
                .foregroundStyle(DSColor.textSecondary)
                .lineSpacing(3)
                .padding(.leading, 26)
            HStack(spacing: DSSpacing.sm) { buttons }
                .padding(.leading, 26)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var title: String {
        switch failure {
        case .transient: "The run stopped"
        case .key: "The API key was rejected"
        case .refused: "The model declined this request"
        }
    }

    private var message: String {
        switch failure {
        case .transient(let message): message
        case .key: "Add a working Anthropic key, then try again."
        case .refused:
            "The blocked message stays in this chat, so trying again may be declined too. A new chat starts clean."
        }
    }

    @ViewBuilder private var buttons: some View {
        switch failure {
        case .transient:
            tryAgain
        case .key:
            DSPrimaryButton("Update key", size: .compact, action: actions.updateKey)
            tryAgain
        case .refused:
            DSSecondaryButton("New chat", style: .outlined, action: actions.newChat)
            Button(action: actions.retry) {
                Text("Try again")
                    .font(DSType.subheadlineSemibold)
                    .foregroundStyle(DSColor.accentText)
                    .padding(.horizontal, DSSpacing.md)
                    .frame(minHeight: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    private var tryAgain: some View {
        DSSecondaryButton("Try again", systemImage: "arrow.clockwise", style: .outlined, action: actions.retry)
    }
}

/// Something the chat can't do, docked above the composer, with a way to ask again: 13j, the newest compaction failed,
/// or the stream was refused after the transcript was on screen.
struct DockFailureBanner: View {
    let message: String
    var isRetrying = false
    let retry: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: DSSpacing.md) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(DSColor.statusNeedsYouText)
                .padding(.top, 2)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                Text(message)
                    .font(DSType.subheadline)
                    .foregroundStyle(DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                Button(action: retry) {
                    Text("Try again")
                        .font(DSType.subheadlineSemibold)
                        .foregroundStyle(DSColor.statusNeedsYouText)
                        .padding(.vertical, DSSpacing.ms)
                        .contentShape(Rectangle())
                        .padding(.vertical, -DSSpacing.ms)
                }
                .buttonStyle(.plain)
                .disabled(isRetrying)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.ml)
        .background(DSColor.statusNeedsYouSoft, in: RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                .strokeBorder(DSColor.statusNeedsYouBorder, lineWidth: DSSize.hairline)
        }
    }
}

import SwiftUI

/// One card of the Inbox's `Needs you` section: a secret request with `Enter key` (or `Review`, for a key already saved) and `Decline`, or a question
/// with `Answer`. Both primaries open the chat where the request waits; `Decline` answers it through the store.
struct InboxRequestCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let item: InboxItem
    /// The list's clock, read again each minute so the time moves on while the card is on screen.
    let now: () -> Date
    let isDeclining: Bool
    let onOpen: () -> Void
    let onDecline: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            HStack(alignment: .top, spacing: DSSpacing.md) {
                badge

                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        Text(kicker)
                            .font(DSType.footnoteStrong)
                            .foregroundStyle(DSColor.statusNeedsYouText)
                            .lineLimit(2)

                        Spacer(minLength: 0)

                        TimelineView(.everyMinute) { _ in
                            Text(InboxFormat.relativeTime(item.createdAt, now: now()))
                        }
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textTertiary)
                        .monospacedDigit()
                        .lineLimit(1)
                    }

                    headline
                        .font(DSType.bodyStrong)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    detail
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }

            actions
        }
        .padding(DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .shadow(color: DSColor.shadow.opacity(0.35), radius: 1, y: 1)
    }

    /// Side by side under the text. At accessibility sizes there is no room for two pills and a 48pt
    /// indent, so they stack full width and the indent goes away.
    private var actions: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSPrimaryButton(primaryTitle, style: .accent, size: .compact, fullWidth: true, action: onOpen)
                    if secret != nil {
                        DSSecondaryButton("Decline", style: .filled, isDisabled: isDeclining, action: onDecline)
                            .frame(maxWidth: .infinity)
                    }
                }
            } else {
                HStack(spacing: DSSpacing.sm) {
                    DSPrimaryButton(primaryTitle, style: .accent, size: .compact, action: onOpen)
                    if secret != nil {
                        DSSecondaryButton("Decline", style: .filled, isDisabled: isDeclining, action: onDecline)
                    }
                }
            }
        }
        .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 0 : DSSize.rowIcon + DSSpacing.md)
    }

    private var secret: SecretRequest? {
        if case .secret(let secret) = item.request { secret } else { nil }
    }

    private var kicker: String {
        switch item.request {
        case .secret:
            "Secret request"
        case .question(let question):
            question.questions.count == 1 ? "1 question" : "\(question.questions.count) questions"
        }
    }

    /// A secret's name and its hosts are code, so they are set in the code face inside the sentence, one size under
    /// the words around them, as inline code is in a message.
    private var headline: Text {
        switch item.request {
        case .secret(let secret):
            Text("\(secret.saved == true ? "Send" : "Needs") \(Text(secret.name).font(DSType.codeStrong))")
        case .question(let question):
            Text(question.questions.first?.question ?? InboxFormat.title(of: item.session))
        }
    }

    private var detail: Text {
        let chat = InboxFormat.title(of: item.session)
        switch item.request {
        case .secret(let secret):
            guard !secret.hosts.isEmpty else { return Text(chat) }
            return Text("\(chat) · \(secret.saved == true ? "to" : "for") \(Text(secret.hosts.joined(separator: ", ")).font(DSType.codeSmall))")
        case .question:
            // Not the run's state: asking a question ends the run, so the server calls it completed ("finished")
            // while the agent waits for the answer, and the card is itself the news that it waits.
            return Text(chat)
        }
    }

    private var primaryTitle: String {
        guard let secret else { return "Answer" }
        return secret.saved == true ? "Review" : "Enter key"
    }

    private var badge: some View {
        Image(systemName: secret == nil ? "questionmark.circle" : "exclamationmark.shield")
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(DSColor.statusNeedsYou)
            .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
            .background(
                DSColor.statusNeedsYouSoft,
                in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
            )
            .accessibilityHidden(true)
    }
}

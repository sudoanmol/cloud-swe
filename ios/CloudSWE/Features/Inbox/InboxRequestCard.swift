import SwiftUI

/// One card of the Inbox's `Needs you` section: a secret request with `Enter key` (or `Review`, for a key already
/// saved) and `Decline`, or a question with `Answer`. The main button opens the chat where the request waits.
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
                            Text(ChatAge.recent(item.request.createdAt, now: now(), calendar: .current).label())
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

            buttons
        }
        .padding(DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .shadow(color: DSColor.shadow.opacity(0.35), radius: 1, y: 1)
    }

    /// Side by side under the text. At accessibility sizes there is no room for two pills and the badge's indent, so
    /// they stack full width and the indent goes away.
    private var buttons: some View {
        let isLarge = dynamicTypeSize.isAccessibilitySize
        return DSAdaptiveRow {
            DSPrimaryButton(title: mainTitle, size: .compact, fullWidth: isLarge, action: onOpen)
            if secret != nil {
                DSSecondaryButton(title: "Decline", style: .filled, isDisabled: isDeclining, action: onDecline)
                    .frame(maxWidth: isLarge ? .infinity : nil)
            }
        }
        .padding(.leading, isLarge ? 0 : DSSize.rowIcon + DSSpacing.md)
    }

    private var secret: SecretRequest? {
        if case .secret(let secret) = item.request { secret } else { nil }
    }

    private var mainTitle: String {
        guard let secret else { return "Answer" }
        return secret.saved == true ? "Review" : "Enter key"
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
            Text(question.questions[0].question)
        }
    }

    /// A question's chat goes without its run's state: asking ends the run, so the server calls it completed while the
    /// agent waits for the answer.
    private var detail: Text {
        let chat = ChatText.title(item.session)
        guard let secret else { return Text(chat) }
        let hosts = Text(secret.hosts.joined(separator: ", ")).font(DSType.codeSmall)
        return Text("\(chat) · \(secret.saved == true ? "to" : "for") \(hosts)")
    }

    private var badge: some View {
        DSSymbol(
            name: secret == nil ? "questionmark.circle" : "exclamationmark.shield", size: 18, weight: .medium,
            tint: DSColor.statusNeedsYou
        )
        .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
        .background(DSColor.statusNeedsYouSoft, in: .rect(cornerRadius: DSRadius.control, style: .continuous))
    }
}

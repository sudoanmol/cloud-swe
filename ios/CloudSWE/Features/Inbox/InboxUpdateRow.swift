import SwiftUI

/// One row of the Inbox below the request cards: a chat whose run finished or failed, or one that changed since it was
/// last opened here.
struct InboxUpdateRow: View {
    let chat: SessionSummary
    let isUnread: Bool
    /// The list's clock, read again each minute so the time moves on while the row is on screen, in what it shows and
    /// in what VoiceOver speaks alike.
    let now: () -> Date
    let action: () -> Void

    var body: some View {
        TimelineView(.everyMinute) { _ in
            row(time: ChatAge.recent(chat.updatedAt, now: now(), calendar: .current).label())
        }
    }

    private func row(time: String) -> some View {
        let name = ChatText.title(chat)
        return Button(action: action) {
            HStack(alignment: .top, spacing: DSSpacing.md) {
                badge
                    .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                    .background(failure == nil ? DSColor.surfaceControl : DSColor.statusErrorSoft, in: Circle())

                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    title
                        .font(DSType.body)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    Text(isUnread ? ChatText.preview(chat) : name)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(time)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .monospacedDigit()
                    .padding(.trailing, DSSpacing.lg)
            }
            .padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.screenMargin)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            isUnread
                ? "\(name), unread, \(time)"
                : "\(failure.map { "Run failed: \($0)" } ?? "Finished"), \(name), \(time)"
        )
        .accessibilityAddTraits(.isButton)
    }

    /// Why the run failed, on a row that says so.
    private var failure: String? {
        if !isUnread, case .failed(let failure) = chat.run { failure.message } else { nil }
    }

    private var title: Text {
        let failed = failure.map { ": \($0)" }
        let words = isUnread ? ChatText.title(chat) : failed == nil ? "Finished" : "Run failed"
        return Text("\(Text(words).fontWeight(.semibold))\(failed ?? "")")
    }

    @ViewBuilder private var badge: some View {
        if isUnread {
            DSStatusDot(tone: .unread, size: .medium)
        } else {
            Image(systemName: failure == nil ? "checkmark" : "exclamationmark")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(failure == nil ? DSColor.textPrimary : DSColor.statusError)
        }
    }
}

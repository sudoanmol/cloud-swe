import SwiftUI

/// One row of the Inbox below the request cards: a chat whose run finished or failed (`Updates`), or a chat that
/// changed since it was last opened on this phone (`Unread`).
nonisolated enum InboxUpdate: Identifiable, Hashable, Sendable {
    case finished(SessionSummary)
    case failed(SessionSummary, message: String)
    case unread(SessionSummary)

    var chat: SessionSummary {
        switch self {
        case .finished(let chat), .failed(let chat, _), .unread(let chat): chat
        }
    }

    var id: String {
        "\(kind)-\(chat.id.rawValue)"
    }

    private var kind: String {
        switch self {
        case .finished: "finished"
        case .failed: "failed"
        case .unread: "unread"
        }
    }
}

/// A row with a 32pt tinted icon, a title line, the chat's name and the time. Tapping it opens the chat.
struct InboxUpdateRow: View {
    let update: InboxUpdate
    /// The list's clock, read again each minute so the time moves on while the row is on screen, in what it shows and
    /// in what VoiceOver speaks alike.
    let now: () -> Date
    let action: () -> Void

    var body: some View {
        TimelineView(.everyMinute) { _ in
            row(time: InboxFormat.relativeTime(update.chat.updatedAt, now: now()))
        }
    }

    private func row(time: String) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: DSSpacing.md) {
                badge

                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    titleText
                        .font(DSType.body)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    Text(subtitle)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: DSSpacing.sm) {
                    Text(time)
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .monospacedDigit()
                    Color.clear
                        .frame(width: 8, height: 8)
                }
            }
            .padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.screenMargin)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel(time: time))
        .accessibilityAddTraits(.isButton)
    }

    private var titleText: Text {
        switch update {
        case .finished:
            Text("Finished").fontWeight(.semibold)
        case .failed(_, let message):
            Text("\(Text("Run failed").fontWeight(.semibold)): \(message)")
        case .unread(let chat):
            Text(InboxFormat.title(of: chat)).fontWeight(.semibold)
        }
    }

    private var subtitle: String {
        switch update {
        case .finished(let chat), .failed(let chat, _):
            InboxFormat.title(of: chat)
        case .unread(let chat):
            chat.preview.map(PreviewText.plain) ?? InboxFormat.statusWord(of: chat)
        }
    }

    @ViewBuilder
    private var badge: some View {
        switch update {
        case .finished:
            Image(systemName: "checkmark")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                .background(DSColor.surfaceControl, in: Circle())
                .accessibilityHidden(true)
        case .failed:
            Image(systemName: "exclamationmark")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(DSColor.statusError)
                .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                .background(DSColor.statusErrorSoft, in: Circle())
                .accessibilityHidden(true)
        case .unread:
            ZStack {
                Circle()
                    .fill(DSColor.surfaceControl)
                    .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                DSStatusDot(tone: .unread, size: .medium)
            }
            .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
            .accessibilityHidden(true)
        }
    }

    private func accessibilityLabel(time: String) -> String {
        switch update {
        case .finished(let chat): "Finished, \(InboxFormat.title(of: chat)), \(time)"
        case .failed(let chat, let message): "Run failed: \(message), \(InboxFormat.title(of: chat)), \(time)"
        case .unread(let chat): "\(InboxFormat.title(of: chat)), unread, \(time)"
        }
    }
}

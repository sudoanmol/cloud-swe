import SwiftUI
import UIKit

/// The card a long press lifts out of a chat row (04c): the title, where the work stands and the newest message.
struct ChatPreviewCard: View {
    let chat: SessionSummary
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(ChatText.title(chat))
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                Text(ChatText.headline(chat, now: now))
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textTertiary)
            }
            Rectangle()
                .fill(DSColor.separatorSubtle)
                .frame(height: DSSize.hairline)
            Text(ChatText.preview(chat))
                .font(DSType.detail)
                .foregroundStyle(DSColor.textPrimary)
            if chat.preview != nil {
                Text("Newest message")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textTertiary)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.lg)
        .frame(width: ChatsMetrics.previewWidth, alignment: .leading)
        .background(DSColor.surface)
        .accessibilityElement(children: .combine)
    }
}

/// The blue dot beside `Mark as read`. A menu tints its symbols, so the dot is drawn in its own colour.
struct UnreadMenuDot: View {
    var body: some View {
        let size = UIImage.SymbolConfiguration(pointSize: ChatsMetrics.menuDot)
        if let dot = UIImage(systemName: "circle.fill", withConfiguration: size) {
            Image(uiImage: dot.withTintColor(UIColor(DSColor.statusUnread), renderingMode: .alwaysOriginal))
        }
    }
}

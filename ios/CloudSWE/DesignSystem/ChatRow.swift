import SwiftUI

// MARK: - Section Header

/// Uppercase section header repeated across Chats, Inbox, Settings, Pickers, and Command output.
struct DSSectionHeader: View {
    enum Alignment {
        /// 16pt leading padding (Settings, Environment, Background commands, Pickers).
        case grouped
        /// 4pt leading padding (Inbox, Search, Output cards).
        case card
        /// 44pt leading padding aligning with chat row titles past the status dot column.
        case chatList
        /// No extra horizontal padding.
        case flush

        var leadingPadding: CGFloat {
            switch self {
            case .grouped: DSSpacing.screenMargin
            case .card: DSSpacing.xxs
            case .chatList: DSSpacing.chatSectionIndent
            case .flush: 0
            }
        }
    }

    let title: String
    let alignment: Alignment

    init(_ title: String, alignment: Alignment = .grouped) {
        self.title = title
        self.alignment = alignment
    }

    var body: some View {
        Text(title)
            .dsSectionHeaderStyle()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, alignment.leadingPadding)
            .padding(.trailing, DSSpacing.contentMargin)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Chat List Row Pieces

/// Fixed 16pt status column aligning chat row titles cleanly whether a dot is present or not.
struct DSChatStatusColumn: View {
    let tone: DSStatusTone?
    let showsHalo: Bool

    init(tone: DSStatusTone?, showsHalo: Bool = false) {
        self.tone = tone
        self.showsHalo = showsHalo
    }

    var body: some View {
        Group {
            if let tone {
                DSStatusDot(
                    tone: tone,
                    size: tone == .unread ? .medium : .large,
                    showsHalo: showsHalo
                )
            } else {
                Color.clear
                    .frame(width: DSSize.statusDotLarge, height: DSSize.statusDotLarge)
            }
        }
        .frame(width: DSSize.statusDotSlot, alignment: .center)
    }
}

/// Monospace repository tag displayed on the trailing edge of a chat row (`cloud-swe`, `bubbles`).
struct DSRepoLabel: View {
    let name: String

    init(_ name: String) {
        self.name = name
    }

    var body: some View {
        Text(name)
            .font(DSType.monoSmall)
            .foregroundStyle(DSColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
    }
}

/// Relative timestamp label (`1m`, `4m`, `2h`, `Mon`), tinted accent when a chat is actively running.
struct DSRelativeTimeLabel: View {
    let text: String
    let isActive: Bool

    init(_ text: String, isActive: Bool = false) {
        self.text = text
        self.isActive = isActive
    }

    var body: some View {
        Text(text)
            .font(isActive ? DSType.captionMedium : DSType.caption)
            .foregroundStyle(isActive ? DSColor.accent : DSColor.textSecondary)
            .monospacedDigit()
            .lineLimit(1)
    }
}

/// Shared chat list row combining status dot column, title, relative time, preview/status line, and mono repo label.
/// Switches to a stacked layout at accessibility Dynamic Type sizes to prevent clipping.
struct DSChatListRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let preview: String
    let previewTone: DSStatusTone?
    let statusTone: DSStatusTone?
    let isRunning: Bool
    let isEmphasized: Bool
    let relativeTime: String
    let repository: String?
    let showsSeparator: Bool

    init(
        title: String,
        preview: String,
        previewTone: DSStatusTone? = nil,
        statusTone: DSStatusTone? = nil,
        isRunning: Bool = false,
        isEmphasized: Bool = false,
        relativeTime: String,
        repository: String? = nil,
        showsSeparator: Bool = true
    ) {
        self.title = title
        self.preview = preview
        self.previewTone = previewTone
        self.statusTone = statusTone
        self.isRunning = isRunning
        self.isEmphasized = isEmphasized
        self.relativeTime = relativeTime
        self.repository = repository
        self.showsSeparator = showsSeparator
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top, spacing: DSSpacing.md) {
                DSChatStatusColumn(tone: statusTone, showsHalo: isRunning)
                    .padding(.top, statusTone == .unread ? 7 : 6)

                VStack(alignment: .leading, spacing: 3) {
                    if dynamicTypeSize.isAccessibilitySize {
                        Text(title)
                            .font(isEmphasized ? DSType.rowTitleSemibold : DSType.rowTitleMedium)
                            .foregroundStyle(DSColor.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)

                        Text(preview)
                            .font(previewFont)
                            .foregroundStyle(previewColor)
                            .lineLimit(2)

                        HStack(spacing: DSSpacing.sm) {
                            DSRelativeTimeLabel(relativeTime, isActive: isRunning)
                            if let repository {
                                DSRepoLabel(repository)
                            }
                        }
                    } else {
                        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                            Text(title)
                                .font(isEmphasized ? DSType.rowTitleSemibold : DSType.rowTitleMedium)
                                .foregroundStyle(DSColor.textPrimary)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            DSRelativeTimeLabel(relativeTime, isActive: isRunning)
                        }

                        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.ms) {
                            Text(preview)
                                .font(previewFont)
                                .foregroundStyle(previewColor)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            if let repository {
                                DSRepoLabel(repository)
                            }
                        }
                    }
                }
            }
            .padding(.vertical, DSSpacing.md)
            .padding(.leading, DSSpacing.screenMargin)
            .padding(.trailing, DSSpacing.contentMargin)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())

            if showsSeparator {
                Rectangle()
                    .fill(DSColor.separator)
                    .frame(height: DSSize.hairline)
                    .padding(.leading, DSSpacing.chatSectionIndent)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
    }

    private var previewColor: Color {
        previewTone?.textColor ?? DSColor.textSecondary
    }

    private var previewFont: Font {
        previewTone == .needsYou ? DSType.subheadlineMedium : DSType.subheadline
    }

    private var accessibilityLabel: String {
        var parts: [String] = []
        if let statusTone {
            parts.append(statusTone.accessibilityName)
        }
        parts.append(title)
        parts.append(preview)
        if let repository {
            parts.append("repository \(repository)")
        }
        parts.append(relativeTime)
        return parts.joined(separator: ", ")
    }
}

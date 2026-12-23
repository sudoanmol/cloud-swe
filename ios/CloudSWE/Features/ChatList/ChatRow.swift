import SwiftUI

/// What one row of the main or archived list shows.
nonisolated struct ChatRowContent: Hashable, Sendable {
    var title: String
    var preview: String
    var previewTone: DSStatusTone?
    var statusTone: DSStatusTone?
    var isEmphasized = false
    var time: String
    var repository: String?
    var accessibilityLabel: String

    /// The agent is working and waits on nothing: the dot has a halo and the time is tinted.
    var isRunning: Bool { statusTone == .running }
}

nonisolated extension ChatRowContent {
    /// A row of the main list.
    init(
        _ chat: SessionSummary, isUnread: Bool, now: Date, calendar: Calendar = .current, locale: Locale = .current
    ) {
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
        title = ChatText.title(chat)
        time = age.label(calendar: calendar, locale: locale)
        repository = ChatText.repository(chat)

        statusTone = chat.statusTone ?? (isUnread ? .unread : nil)
        if chat.needsYou {
            previewTone = .needsYou
            preview = "Needs you · \(chat.openRequests) request\(chat.openRequests == 1 ? "" : "s")"
        } else if case .failed(let failure) = chat.run {
            previewTone = .failed
            preview = "Run failed · \(failure.message)"
        } else {
            preview = ChatText.preview(chat)
        }
        isEmphasized = chat.isActive || isUnread

        accessibilityLabel = Self.spoken([
            statusTone.map(\.accessibilityName), isUnread && statusTone != .unread ? "Unread" : nil, title, preview,
            repository.map { "repository \($0)" }, age.spoken(calendar: calendar, locale: locale),
        ])
    }

    /// A row of the archived list, which counts down to deletion instead of showing a message.
    init(archived chat: SessionSummary, now: Date) {
        let age = ChatAge.elapsed(since: chat.archivedAt ?? chat.updatedAt, now: now)
        let days = chat.daysUntilDeletion(now: now)
        title = ChatText.title(chat)
        preview = days.map { ChatText.deletion(days: $0) } ?? ChatText.preview(chat)
        previewTone = days.map { $0 <= 1 } == true ? .failed : nil
        time = age.label()
        repository = ChatText.repository(chat)
        accessibilityLabel = Self.spoken([
            title, preview, repository.map { "repository \($0)" }, "archived \(age.spoken())",
        ])
    }

    private static func spoken(_ parts: [String?]) -> String {
        parts.compactMap(\.self).joined(separator: ", ")
    }
}

/// A chat's status dot, in a column as wide with a dot as without one, so titles line up.
struct ChatStatusColumn: View {
    let tone: DSStatusTone?

    var body: some View {
        ZStack {
            if let tone {
                DSStatusDot(tone: tone, size: tone == .unread ? .medium : .large, showsHalo: tone == .running)
            }
        }
        .frame(width: DSSize.statusDotSlot, height: DSSize.statusDotSlot)
    }
}

/// A chat in a list. Its text stacks at the accessibility sizes, so nothing is cut.
struct ChatRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let content: ChatRowContent

    var body: some View {
        HStack(alignment: .top, spacing: DSSpacing.md) {
            ChatStatusColumn(tone: content.statusTone)
                .padding(.top, DSSpacing.xs)

            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                if dynamicTypeSize.isAccessibilitySize {
                    titleLabel
                        .fixedSize(horizontal: false, vertical: true)
                    previewLabel
                        .lineLimit(2)
                    HStack(spacing: DSSpacing.sm) {
                        timeLabel
                        repositoryLabel
                    }
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        titleLabel
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        timeLabel
                    }
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        previewLabel
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        repositoryLabel
                    }
                }
            }
        }
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.screenMargin)
        .frame(minHeight: DSSize.minTapTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(content.accessibilityLabel)
    }

    private var titleLabel: some View {
        Text(content.title)
            .font(content.isEmphasized ? DSType.bodyStrong : DSType.body)
            .foregroundStyle(DSColor.textPrimary)
    }

    private var previewLabel: some View {
        Text(content.preview)
            .font(DSType.detail)
            .foregroundStyle(content.previewTone?.textColor ?? DSColor.textSecondary)
    }

    private var timeLabel: some View {
        Text(content.time)
            .font(DSType.footnote)
            .foregroundStyle(content.isRunning ? DSColor.accent : DSColor.textSecondary)
            .monospacedDigit()
            .lineLimit(1)
    }

    @ViewBuilder private var repositoryLabel: some View {
        if let repository = content.repository {
            Text(repository)
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
    }
}

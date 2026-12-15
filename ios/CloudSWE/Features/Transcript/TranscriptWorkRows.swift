import SwiftUI

/// The leading icon of a work row: muted, in one column so the words of every work row line up.
struct WorkIcon: View {
    static let width: CGFloat = 18

    let systemName: String

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(DSColor.iconMuted)
            .frame(width: Self.width)
            .accessibilityHidden(true)
    }
}

/// The chevron after a row that opens in place: right while closed, down while open.
struct DisclosureChevron: View {
    let isExpanded: Bool

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(DSColor.chevron)
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
            .accessibilityHidden(true)
    }
}

// MARK: - Thought

/// A thought: a quiet row with its first line, opening in place to the whole text. While the model writes it, it reads
/// "Thinking" under a sweeping highlight, with the first line under it as it arrives.
struct ThoughtRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let thought: TranscriptRow.Thought
    let toggle: () -> Void

    var body: some View {
        if thought.isLive {
            live
        } else if thought.canExpand {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Button(action: toggle) { header }
                    .buttonStyle(DSPressButtonStyle(.row))
                    .accessibilityLabel("Thought: \(thought.line)")
                    .accessibilityValue(thought.isExpanded ? "Open" : "Closed")
                    .accessibilityHint(thought.isExpanded ? "Hides the whole thought" : "Shows the whole thought")
                if thought.isExpanded {
                    ThoughtBody(markdown: thought.text)
                        .padding(.leading, WorkIcon.width + DSSpacing.sm)
                        .transition(.opacity)
                }
            }
        } else {
            HStack(spacing: DSSpacing.sm) {
                WorkIcon(systemName: "brain")
                Text(thought.label)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            WorkIcon(systemName: "brain")
            // Open, the whole text starts with this line: the row says what it is instead.
            Text(thought.isExpanded ? thought.label : thought.line)
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
                .multilineTextAlignment(.leading)
            DisclosureChevron(isExpanded: thought.isExpanded)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var live: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            WorkIcon(systemName: "brain")
            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(thought.label)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .dsShimmer()
                if !thought.line.isEmpty {
                    Text(thought.line)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textTertiary)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
                        .contentTransition(.opacity)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// A thought's whole text, muted and one size down, in a box of its own height up to a cap. A longer thought scrolls
/// inside the box, and fades out at the bottom while there is more below.
private struct ThoughtBody: View {
    /// About twelve lines of `detail` text: enough to read a thought without losing the chat around it.
    static let cap: CGFloat = 240
    static let fade: CGFloat = 32

    let markdown: String
    @State private var height: CGFloat = 0
    @State private var isAtEnd = false

    var body: some View {
        ScrollView {
            MarkdownView(markdown: markdown, style: .thought)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(height, Self.cap))
        .onScrollGeometryChange(for: Bool.self, of: { $0.contentOffset.y + $0.containerSize.height >= $0.contentSize.height - 1 }) {
            _, atEnd in isAtEnd = atEnd
        }
        .mask {
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .black.opacity(fades ? 0 : 1)], startPoint: .top, endPoint: .bottom)
                    .frame(height: Self.fade)
            }
        }
    }

    private var fades: Bool { height > Self.cap && !isAtEnd }
}

// MARK: - Tool group

/// Calls made in a row, as one line: "Read 3 files and ran 2 commands", opening in place to its calls. While it is the
/// running turn's newest work it names what it is doing now ("Running pnpm test") under a sweeping highlight, with
/// the thought being written above it.
struct ToolGroupRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let group: TranscriptRow.ToolGroup
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                if let thought = group.thought {
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        WorkIcon(systemName: "brain")
                        Text(thought)
                            .font(DSType.detail)
                            .foregroundStyle(DSColor.textTertiary)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
                            .multilineTextAlignment(.leading)
                    }
                }
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                    WorkIcon(systemName: group.thought == nil ? "square.stack" : "ellipsis")
                    Text(group.activity ?? group.summary)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.leading)
                        .dsShimmer(group.isLive)
                    if group.failed {
                        Text("failed")
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.statusError)
                    }
                    DisclosureChevron(isExpanded: group.isExpanded)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue(group.isExpanded ? "Open" : "Closed")
        .accessibilityHint(group.isExpanded ? "Hides the \(group.count) calls" : "Shows the \(group.count) calls")
        .accessibilityAddTraits(.isButton)
    }

    private var label: String {
        let words = [group.thought, group.activity ?? group.summary].compactMap(\.self).joined(separator: ". ")
        return group.failed ? "\(words), the last call failed" : words
    }
}

// MARK: - Fold

/// "Worked for 2m 14s": a finished run's work folded into one line. A tap opens the work in place, under it. While the
/// turn runs, the same line reads "Working for 12s", ticking once a second, above work that is already open.
struct FoldRow: View {
    let fold: TranscriptRow.Fold
    /// The time "Working for …" counts to.
    let clock: () -> Date
    let toggle: () -> Void

    var body: some View {
        if fold.canExpand {
            Button(action: toggle) {
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                    label(fold.label(now: clock()))
                    DisclosureChevron(isExpanded: fold.isExpanded)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityLabel(fold.label(now: clock()))
            .accessibilityValue(fold.isExpanded ? "Open" : "Closed")
            .accessibilityHint(fold.isExpanded ? "Hides the work" : "Shows the work")
        } else {
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                label(fold.label(now: clock()))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func label(_ text: String) -> some View {
        Text(text)
            .font(DSType.detail)
            .foregroundStyle(DSColor.textSecondary)
            .monospacedDigit()
    }
}

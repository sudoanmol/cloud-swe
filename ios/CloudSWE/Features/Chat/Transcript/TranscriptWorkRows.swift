import SwiftUI

/// The leading icon of a work row: muted, in one column so the words of every work row line up.
struct WorkIcon: View {
    static let width: CGFloat = 18

    let systemName: String

    var body: some View {
        DSSymbol(name: systemName, size: 14, weight: .medium, tint: DSColor.iconMuted)
            .frame(width: Self.width)
    }
}

/// A work row's icon and its words: up to `lines` of them, and all of them at accessibility sizes.
private struct WorkLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let icon: String
    let text: String
    var color = DSColor.textSecondary
    var lines = 3
    var isLive = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            WorkIcon(systemName: icon)
            Text(text)
                .font(DSType.detail)
                .foregroundStyle(color)
                .lineLimit(typeSize.isAccessibilitySize ? nil : lines)
                .truncationMode(lines == 1 ? .middle : .tail)
                .multilineTextAlignment(.leading)
                .dsShimmer(isLive)
        }
    }
}

/// The chevron after a row that opens in place: right while closed, down while open.
private struct DisclosureChevron: View {
    let isExpanded: Bool

    var body: some View {
        DSSymbol(name: "chevron.right", size: 11, tint: DSColor.chevron)
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
    }
}

/// A row that opens in place.
private struct DisclosureButton<Label: View>: View {
    let isExpanded: Bool
    /// What it opens, after "Shows" and "Hides".
    let hint: String
    let toggle: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button(action: toggle) {
            label
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityValue(isExpanded ? "Open" : "Closed")
        .accessibilityHint("\(isExpanded ? "Hides" : "Shows") \(hint)")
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
                DisclosureButton(isExpanded: thought.isExpanded, hint: "the whole thought", toggle: toggle) {
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        // Open, the whole text starts with this line: the row says what it is instead.
                        WorkLine(icon: "brain", text: thought.isExpanded ? "Thought" : thought.line)
                        DisclosureChevron(isExpanded: thought.isExpanded)
                    }
                }
                .accessibilityLabel("Thought: \(thought.line)")
                if thought.isExpanded {
                    QuietText(markdown: thought.text)
                        .padding(.leading, WorkIcon.width + DSSpacing.sm)
                        .transition(.opacity)
                }
            }
        } else {
            WorkLine(icon: "brain", text: "Thought")
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
        }
    }

    private var live: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            WorkIcon(systemName: "brain")
            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text("Thinking")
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

/// What another agent sent or how a command stands: a quiet row that says so, opening in place to the text.
struct NoteRow: View {
    let note: AgentNote
    let toggle: () -> Void

    private var icon: String {
        switch note.source {
        case .agent: "person.2"
        case .command: "terminal"
        }
    }

    var body: some View {
        if note.text.isEmpty {
            WorkLine(icon: icon, text: note.title)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
        } else {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DisclosureButton(isExpanded: note.isExpanded, hint: "the text", toggle: toggle) {
                    HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                        WorkLine(icon: icon, text: note.title)
                        DisclosureChevron(isExpanded: note.isExpanded)
                    }
                }
                if note.isExpanded {
                    QuietText(markdown: note.text)
                        .padding(.leading, WorkIcon.width + DSSpacing.sm)
                        .transition(.opacity)
                }
            }
        }
    }
}

/// The whole text of a thought or a note, muted and one size down, in a box of its own height up to a cap. A longer one scrolls
/// inside the box, and fades out at the bottom while there is more below.
private struct QuietText: View {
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
    let group: TranscriptRow.ToolGroup
    let toggle: () -> Void

    var body: some View {
        DisclosureButton(isExpanded: group.isExpanded, hint: "the \(group.count) calls", toggle: toggle) {
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                if let thought = group.thought {
                    WorkLine(icon: "brain", text: thought, color: DSColor.textTertiary)
                }
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                    WorkLine(
                        icon: group.thought == nil ? "square.stack" : "ellipsis", text: group.activity ?? group.summary,
                        lines: 1, isLive: group.isLive)
                    if group.failed {
                        Text("failed")
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.statusError)
                    }
                    DisclosureChevron(isExpanded: group.isExpanded)
                }
            }
        }
        .accessibilityLabel(label)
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
            DisclosureButton(isExpanded: fold.isExpanded, hint: "the work", toggle: toggle) {
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                    label
                    DisclosureChevron(isExpanded: fold.isExpanded)
                }
            }
        } else {
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                label.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var label: some View {
        Text(fold.label(now: clock()))
            .font(DSType.detail)
            .foregroundStyle(DSColor.textSecondary)
            .monospacedDigit()
    }
}

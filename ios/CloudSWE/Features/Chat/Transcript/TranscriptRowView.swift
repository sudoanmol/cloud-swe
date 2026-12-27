import SwiftUI
import UIKit

/// What a row can ask the screen to do.
struct TranscriptActions {
    /// Opens a tool call's detail, by its entry or its live ID.
    var openTool: (EntryID) -> Void
    /// Offered only while the chat is idle; nil hides Edit.
    var edit: ((EntryID, String) -> Void)?
    var quote: (String) -> Void
    var retry: () -> Void
    var updateKey: () -> Void
    var newChat: () -> Void
    /// An image a message sent, from the server (`GET …/attachments/:id`), cached for the chat.
    var image: (ImageRef) async throws -> UIImage
    /// A steer the model hasn't read, by its operation ID: back into the composer, or dropped.
    var takeBack: (OperationID) -> Void = { _ in }
    var discard: (OperationID) -> Void = { _ in }
    /// Opens or closes a row in place, by its ID.
    var toggle: (String) -> Void = { _ in }
}

/// One `TranscriptRow`.
///
/// Drawn again only when its row changed, or when Edit became possible or stopped being: the chat's body runs on
/// every streamed word, and without this every row on screen ran with it. Its closures aren't compared, so they
/// must do the same thing from one pass to the next.
struct TranscriptRowView: View, Equatable {
    let row: TranscriptRow
    /// The time "Working for …" and a running command's seconds count to. Read once a second by the rows that tick.
    let clock: () -> Date
    let actions: TranscriptActions
    private let offersEdit: Bool

    init(row: TranscriptRow, clock: @escaping () -> Date, actions: TranscriptActions) {
        self.row = row
        self.clock = clock
        self.actions = actions
        offersEdit = actions.edit != nil
    }

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.offersEdit == rhs.offersEdit
    }

    var body: some View {
        switch row.content {
        case .user(let text, let images):
            UserBubble(
                text: text, images: images, steer: row.steer, showsBadge: !row.joinsNextSteer, load: actions.image)
                .contextMenu { userMenu(text) }
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .answers(let pairs):
            AnswersBubble(pairs: pairs)
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .note(let note):
            NoteRow(note: note) { actions.toggle(row.id) }
        case .thought(let thought):
            ThoughtRow(thought: thought) { actions.toggle(row.id) }
        case .reply(let markdown):
            MarkdownView(markdown: markdown, isLive: row.entry == nil)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
        case .tool(let call):
            Button { actions.openTool(call.opens) } label: {
                if call.isLive { LiveToolLine(summary: call.summary) } else { ToolLine(summary: call.summary) }
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityHint("Opens the call's detail")
        case .group(let group):
            ToolGroupRow(group: group) { actions.toggle(row.id) }
        case .uncertain(let command):
            UncertainCard(command: command)
        case .fold(let fold):
            FoldRow(fold: fold, clock: clock) { actions.toggle(row.id) }
        case .summarised:
            SummarisedDivider()
        case .status(let line):
            StatusLineView(line: line, clock: clock)
        case .failure(let failure):
            FailureBlock(failure: failure, actions: actions)
        }
    }

    @ViewBuilder private func userMenu(_ text: String) -> some View {
        // A steer still waiting can come back to the composer, as its strip over the composer once did.
        if row.steer?.canTakeBack == true, let operation = row.steerOperation {
            Button("Take back", systemImage: "arrow.uturn.backward") { actions.takeBack(operation) }
            Button("Discard", systemImage: "xmark", role: .destructive) { actions.discard(operation) }
        }
        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
        if let edit = actions.edit, let entry = row.entry {
            Button("Edit", systemImage: "pencil") { edit(entry, text) }
        }
        Button("Quote in reply", systemImage: "arrowshape.turn.up.left") { actions.quote(text) }
    }
}

// MARK: - Messages

private struct UserBubble: View {
    let text: String
    let images: [ImageRef]
    let steer: TranscriptRow.Steer?
    /// False on a steer clubbed with the next one, which carries the badge for both.
    let showsBadge: Bool
    let load: (ImageRef) async throws -> UIImage

    var body: some View {
        VStack(alignment: .trailing, spacing: DSSpacing.xs) {
            bubble
            if let steer, showsBadge {
                SteerBadge(steer: steer)
            }
        }
        // A long press lifts the bubble with its badge.
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(steer.map { "You, \($0.spoken): \(text)" } ?? "You: \(text)")
    }

    private var bubble: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            if !images.isEmpty {
                HStack(spacing: DSSpacing.sm) {
                    // A steer's images may still be uploading: each new state of it tries a failed one again.
                    ForEach(images, id: \.attachmentId) { SentImage(ref: $0, attempt: steer?.label, load: load) }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(images.count == 1 ? "1 image" : "\(images.count) images")
            }
            Text(text)
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .lineSpacing(2)
        }
        .bubbleSurface()
    }
}

private extension View {
    func bubbleSurface() -> some View {
        padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.lg)
            .background(DSColor.surfaceMuted, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
            .frame(maxWidth: 300, alignment: .trailing)
    }
}

/// "Steer · waiting to be read" under a steered message's bubble, trailing, as T3 Code places it.
private struct SteerBadge: View {
    let steer: TranscriptRow.Steer

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.xs) {
            Image(systemName: "arrow.uturn.forward")
                .font(DSType.footnote)
            Text(steer.label)
                .font(DSType.detail)
                .multilineTextAlignment(.trailing)
        }
        .foregroundStyle(steer.needsAttention ? DSColor.statusNeedsYouText : DSColor.textSecondary)
        .padding(.trailing, DSSpacing.xs)
    }
}

/// A thumbnail of an image a message sent, the size the composer shows it at. A grey tile while it loads, and a
/// photo symbol if it can't.
private struct SentImage: View {
    static let side: CGFloat = 56

    let ref: ImageRef
    /// Changes when it is worth asking again after a failure.
    let attempt: String?
    let load: (ImageRef) async throws -> UIImage

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
            .fill(DSColor.surfaceSubtle)
            .overlay {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else if failed {
                    DSSymbol(name: "photo", size: 18, weight: .regular, tint: DSColor.iconMuted)
                }
            }
            .frame(width: Self.side, height: Self.side)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
            .task(id: [ref.attachmentId.rawValue, attempt]) {
                guard image == nil else { return }
                failed = false
                do {
                    image = try await load(ref)
                } catch is CancellationError {
                } catch {
                    failed = true
                }
            }
    }
}

private struct AnswersBubble: View {
    let pairs: [QuestionAnswers.Pair]

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if pairs.isEmpty {
                Text("You declined to answer.")
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textSecondary)
            }
            ForEach(pairs, id: \.self) { pair in
                HStack(spacing: DSSpacing.sm) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(DSColor.statusIdle)
                        .frame(width: 3)
                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(pair.question)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                        Text(pair.answer)
                            .font(DSType.body)
                            .foregroundStyle(DSColor.textPrimary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .bubbleSurface()
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            pairs.isEmpty
                ? "You declined to answer."
                : "Your answers: " + pairs.map { "\($0.question) \($0.answer)" }.joined(separator: ". "))
    }
}

// MARK: - Steps

private struct ToolLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let summary: ToolSummary

    /// At accessibility sizes the target goes under the verb and wraps, so a path or command is never cut.
    var body: some View {
        let wraps = typeSize.isAccessibilitySize
        HStack(alignment: wraps ? .firstTextBaseline : .center, spacing: DSSpacing.sm) {
            WorkIcon(systemName: summary.icon)
            DSAdaptiveRow(columnSpacing: DSSpacing.lineGap) {
                Text(summary.verb)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .layoutPriority(1)
                if let target = summary.target {
                    Text(target)
                        .font(summary.targetFont)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(wraps ? nil : 1)
                        .truncationMode(.middle)
                }
                if let added = summary.added, let removed = summary.removed {
                    DSDiffCountLabel(additions: added, deletions: removed, font: DSType.detail)
                        .layoutPriority(1)
                }
                if summary.failed {
                    Text("failed")
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.statusError)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// The progress ring: a track with a quarter arc that turns, or stands still under Reduce Motion.
struct ArcSpinner: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var size: CGFloat = 16

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { context in
            let turn = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1)
            ZStack {
                Circle().stroke(DSColor.controlTrack, lineWidth: 2.4)
                Circle()
                    .trim(from: 0, to: 0.25)
                    .stroke(DSColor.accent, style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
                    .rotationEffect(.degrees(reduceMotion ? 0 : turn * 360))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A call under way: its icon and "Running pnpm test", with a highlight sweeping across the words.
private struct LiveToolLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let summary: ToolSummary

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            WorkIcon(systemName: summary.icon)
            words
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                .truncationMode(.middle)
                .dsShimmer()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary.activeText)
    }

    private var words: Text {
        let verb = Text(summary.activeVerb).font(DSType.detail)
        guard let target = summary.target else { return verb }
        return Text("\(verb) \(Text(target).font(summary.targetFont))")
    }
}

private struct UncertainCard: View {
    let command: String

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack(alignment: .top, spacing: DSSpacing.sm) {
                DSSymbol(name: "questionmark.circle", size: 16, weight: .medium, tint: DSColor.statusNeedsYouText)
                    .frame(width: 18)
                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    Text("Outcome unknown")
                        .font(DSType.footnoteStrong)
                        .foregroundStyle(DSColor.statusNeedsYouText)
                    Text(command)
                        .font(DSType.codeSmall)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(DSSpacing.md)
            .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))

            Text("Couldn't reach the sandbox. Nothing new runs until this is known.")
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .padding(.horizontal, DSSpacing.md)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct SummarisedDivider: View {
    var body: some View {
        HStack(spacing: DSSpacing.md) {
            DSSeparator()
            Text("Earlier messages summarised")
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textTertiary)
                .fixedSize()
            DSSeparator()
        }
        .padding(.vertical, DSSpacing.xs)
        .accessibilityElement(children: .combine)
    }
}

private extension ToolSummary {
    var targetFont: Font { isTargetCode ? DSType.code : DSType.detail }
}

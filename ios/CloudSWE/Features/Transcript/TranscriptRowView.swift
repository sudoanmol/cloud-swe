import SwiftUI
import UIKit

/// What a row can ask the screen to do.
struct TranscriptActions {
    /// Opens the work log at the turn whose first entry is given; nil shows the whole chat.
    var openWorkLog: (EntryID?) -> Void
    var openCommand: (EntryID) -> Void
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
}

/// One `TranscriptRow`.
struct TranscriptRowView: View {
    let row: TranscriptRow
    /// The time "Working for …" and a running command's seconds count to. Read once a second by the rows that tick.
    let clock: () -> Date
    let actions: TranscriptActions

    var body: some View {
        switch row.content {
        case .user(let text, let images):
            UserBubble(
                text: text, images: images, steer: row.steer, showsBadge: !row.joinsNextSteer, load: actions.image)
                .contextMenu { userMenu(text) }
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .answers(let pairs):
            AnswersBubble(pairs: pairs)
        case .thought(let seconds):
            Text(seconds.map { "Thought for \($0)s" } ?? "Thought")
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
        case .thinking:
            Text("Thinking…")
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
        case .reply(let markdown):
            MarkdownView(markdown: markdown, isLive: row.entry == nil)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
        case .tool(let summary):
            ToolLine(summary: summary)
                .onTapGesture { if summary.isCommand, let entry = row.entry { actions.openCommand(entry) } }
                .accessibilityAddTraits(summary.isCommand ? .isButton : [])
        case .commands(let count):
            Button { actions.openWorkLog(row.turn) } label: {
                HStack(spacing: DSSpacing.sm) {
                    ToolIcon(icon: .terminal)
                    Text("Ran \(count) commands in parallel")
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(DSColor.chevron)
                        .accessibilityHidden(true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityHint("Opens the work log")
        case .running(let summary, let startedAt):
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                RunningPill(summary: summary, seconds: startedAt.map { max(0, Int(clock().timeIntervalSince($0))) })
            }
            .onTapGesture { if summary.isCommand, let entry = row.entry { actions.openCommand(entry) } }
        case .uncertain(let command):
            UncertainCard(command: command)
        case .worked(let seconds, let steps):
            Button { actions.openWorkLog(row.turn) } label: {
                Text("Worked for \(TranscriptFormat.duration(seconds)) · \(steps) \(steps == 1 ? "step" : "steps") ›")
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityHint("Opens the work log")
        case .summarised:
            SummarisedDivider()
        case .status(let line):
            if case .working = line {
                // Like "Worked for …" on a finished turn, the running turn's line opens its steps.
                Button { actions.openWorkLog(row.turn) } label: {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        StatusLineView(line: line, now: clock())
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(DSPressButtonStyle(.row))
                .accessibilityHint("Opens the work log")
            } else {
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    StatusLineView(line: line, now: clock())
                }
            }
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

nonisolated enum TranscriptFormat {
    /// "48s", "1m 48s", "2m 05s", "1h 04m".
    static func duration(_ seconds: Int) -> String {
        let seconds = max(0, seconds)
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3600 { return "\(seconds / 60)m \(twoDigits(seconds % 60))s" }
        return "\(seconds / 3600)h \(twoDigits(seconds % 3600 / 60))m"
    }

    /// "0:24", "1:05".
    static func countdown(_ seconds: Int) -> String {
        let seconds = max(0, seconds)
        return "\(seconds / 60):\(twoDigits(seconds % 60))"
    }

    private static func twoDigits(_ value: Int) -> String {
        value < 10 ? "0\(value)" : "\(value)"
    }
}

// MARK: - Messages

private struct UserBubble: View {
    let text: String
    let images: [ImageRef]
    let steer: TranscriptRow.Steer?
    /// False on a steer clubbed with the next one, which carries the badge for both.
    var showsBadge = true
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
        .padding(.vertical, DSSpacing.md)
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
    var attempt: String? = nil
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
                    Image(systemName: "photo")
                        .font(.system(size: 18, weight: .regular))
                        .foregroundStyle(DSColor.iconMuted)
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
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.lg)
        .background(DSColor.surfaceMuted, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .frame(maxWidth: 300, alignment: .trailing)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            pairs.isEmpty
                ? "You declined to answer."
                : "Your answers: " + pairs.map { "\($0.question) \($0.answer)" }.joined(separator: ". "))
    }
}

// MARK: - Steps

private struct ToolIcon: View {
    let icon: ToolSummary.Icon

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(DSColor.iconMuted)
            .frame(width: 18)
            .accessibilityHidden(true)
    }

    private var symbol: String {
        switch icon {
        case .file: "doc"
        case .terminal: "apple.terminal"
        case .edit: "pencil.line"
        case .search: "magnifyingglass"
        case .folder: "folder"
        case .web: "globe"
        case .script: "curlybraces"
        case .git: "arrow.triangle.branch"
        case .environment: "key"
        case .other: "wrench.and.screwdriver"
        }
    }
}

private struct ToolLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let summary: ToolSummary

    /// At accessibility sizes the target goes under the verb and wraps, so a path or command is never cut.
    var body: some View {
        let wraps = typeSize.isAccessibilitySize
        let layout = wraps
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.lineGap))
            : AnyLayout(HStackLayout(spacing: DSSpacing.sm))
        HStack(alignment: wraps ? .firstTextBaseline : .center, spacing: DSSpacing.sm) {
            ToolIcon(icon: summary.icon)
            layout {
                Text(summary.verb)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .layoutPriority(1)
                if let target = summary.target {
                    Text(target)
                        .font(summary.isTargetCode ? DSType.code : DSType.detail)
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

private struct RunningPill: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let summary: ToolSummary
    let seconds: Int?

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            ArcSpinner()
                .frame(width: 18)
            summary.styledText(prose: DSType.footnote, code: DSType.codeSmall)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let seconds {
                Text(TranscriptFormat.duration(seconds))
                    .font(DSType.footnote)
                    .monospacedDigit()
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.md)
        .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Running \(summary.runningText)")
    }
}

private struct UncertainCard: View {
    let command: String

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack(alignment: .top, spacing: DSSpacing.sm) {
                Image(systemName: "questionmark.circle")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(DSColor.statusNeedsYouText)
                    .frame(width: 18)
                    .accessibilityHidden(true)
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
            .padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.md)
            .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))

            Text(
                "The sandbox couldn't be reached, so it's not known whether this command finished. Nothing new runs until it is."
            )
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
            line
            Text("Earlier messages summarised")
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textTertiary)
                .fixedSize()
            line
        }
        .padding(.vertical, DSSpacing.xs)
        .accessibilityElement(children: .combine)
    }

    private var line: some View {
        Rectangle().fill(DSColor.separatorSubtle).frame(height: DSSize.hairline)
    }
}

extension ToolSummary {
    /// The verb and target as one line: the verb in the text font and the target in the code font when it is code.
    /// A shell command is the command alone, all code.
    func styledText(prose: Font, code: Font) -> Text {
        if isCommand, let target { return Text(target).font(code) }
        guard let target else { return Text(verb).font(prose) }
        return Text("\(Text(verb).font(prose)) \(Text(target).font(isTargetCode ? code : prose))")
    }
}

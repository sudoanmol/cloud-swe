import Foundation

/// Turns what a `ConversationStore` holds into the chat screen's rows. Pure, so the rules are tested without a view.
///
/// The transcript is read as turns: a message the person sent and everything up to the next one that starts a turn. A
/// message steered into the running turn (`Entry.Message.Sent.steered`) doesn't start one: it starts a new part of
/// the same turn. A turn that is still going shows every step of every part, so nothing above a steer folds when the
/// model reads it. A finished turn folds each part's steps into "Worked for 6m 12s · 14 steps" and shows the part's
/// final reply, with the steer that starts the next part between them. A compaction marker (`pi.compaction`) ends a
/// turn and draws "Earlier messages summarised".
nonisolated enum TranscriptLayout {
    private enum Segment {
        /// A turn in parts: the first starts at the person's message, each later one at a steer.
        case turn([[Entry]])
        case summarised(Entry)
    }

    /// - Parameters:
    ///   - steers: messages sent into a running turn that the phone shows before their entries. One without its entry
    ///     yet is a bubble after the live rows. Its entry, found by operation ID, takes its place: under the same row
    ///     ID with the "Steer" badge when the server marked it steered.
    ///   - expanded: the IDs of the rows the person opened in place.
    static func rows(
        entries: [Entry], live: LiveState, session: Session?, steers: [TranscriptSteer] = [],
        expanded: Set<String> = []
    ) -> [TranscriptRow] {
        let segments = split(entries)
        let expandsLastTurn = isActive(session: session, live: live)
        let lastTurn = segments.lastIndex { if case .turn = $0 { true } else { false } }
        var builder = Builder(questions: session?.questions ?? [], expanded: expanded)

        for (index, segment) in segments.enumerated() {
            switch segment {
            case .summarised(let entry):
                builder.append(.summarised, id: "s-\(entry.id.rawValue)", entry: entry.id)
            case .turn(let parts):
                if expandsLastTurn && index == lastTurn {
                    builder.expanded(parts)
                } else {
                    for part in parts { builder.collapsed(part) }
                }
            }
        }

        // The whole turn, steers and all, so the clock doesn't start again when the model reads one.
        let turnStart = lastTurn.flatMap { index -> Date? in
            if case .turn(let parts) = segments[index] { WorkLogLayout.clockStart(of: parts.flatMap(\.self)) } else { nil }
        }
        if expandsLastTurn {
            builder.live(live, committed: Set(entries.compactMap(\.toolActivity?.id)))
        }
        let arrived = Set(entries.compactMap { $0.sent?.operationId })
        for steer in steers where !arrived.contains(steer.operationId) {
            guard let badge = steer.badge(isActive: expandsLastTurn) else { continue }
            builder.waiting(steer, badge: badge)
        }
        if let session {
            if expandsLastTurn || session.compaction != nil,
                let line = statusLine(session: session, live: live, since: turnStart ?? live.message?.createdAt)
            {
                builder.append(.status(line), id: "status", entry: nil)
            }
            if case .failed(let failure) = session.run {
                builder.append(.failure(TranscriptRow.RunFailure(failure)), id: "failure-\(failure.runId.rawValue)",
                    entry: nil)
            }
        }
        return club(builder.rows)
    }

    /// Steers the model reads together sit together, as messages sent one after another do in a messenger: each
    /// bubble but the last leaves its badge to the next, when the two are in a row and their badges would say the
    /// same.
    private static func club(_ rows: [TranscriptRow]) -> [TranscriptRow] {
        var rows = rows
        for index in rows.indices.dropLast() {
            guard let steer = rows[index].steer, rows[index + 1].steer == steer else { continue }
            rows[index].joinsNextSteer = true
        }
        return rows
    }

    /// What "Try again" on a failed run sends: the person's own message that started it, its text and its images, as
    /// a new message under a new operation ID. There is no retry route, and the failed run's message was admitted and
    /// ended, so sending it again is a new message, not a repeat of the old request. The images are named by their
    /// IDs again: the server keeps an image a message named for the session's life, so nothing is uploaded.
    ///
    /// Only the newest user-role entry counts. When the server wrote it (a question's answer, or a secret request's
    /// outcome) that is what started the failed run, and resending an older instruction would repeat finished work:
    /// nil then, and the caller sends "Try again." instead. Nil too when the person wrote nothing.
    static func retryMessage(in entries: [Entry]) -> RetryMessage? {
        guard let entry = entries.last(where: { $0.userText != nil }),
            case .message(let message) = entry.body, let text = entry.userText,
            !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            !QuestionAnswers.isAnswer(text), !SecretRequestOutcomes.isOutcome(text)
        else { return nil }
        let images = message.content.compactMap { block -> AttachmentID? in
            if case .image(let image) = block { image.attachmentId } else { nil }
        }
        return RetryMessage(text: text, images: images)
    }

    /// A run is going, or the live layer holds something: the last turn shows its steps.
    static func isActive(session: Session?, live: LiveState) -> Bool {
        if live.message != nil || !live.tools.isEmpty { return true }
        switch session?.run {
        case .running, .cancelling, .retrying, .uncertain: return true
        default: return false
        }
    }

    static func statusLine(session: Session, live: LiveState, since start: Date?) -> TranscriptRow.StatusLine? {
        if session.compaction != nil { return .compacting }
        switch session.run {
        case .retrying(let retrying): return .retrying(retrying.code, at: retrying.nextAttemptAt)
        case .uncertain: return .checking
        case .cancelling: return .stopping
        default: break
        }
        if live.tools.contains(where: \.isUncertain) { return .checking }
        if session.workspace.state.known == .starting { return .starting }
        return .working(since: start ?? session.updatedAt)
    }

    /// The parts of a chat's turns, oldest first, split the way the transcript folds them: a part starts at each
    /// message the person sent that isn't a question's answer, steered in or not, and a compaction marker ends one
    /// (and is in none). The work log reads them from here too, so its header always says what the transcript's
    /// "Worked for" line for the same part says.
    static func turns(_ entries: [Entry]) -> [[Entry]] {
        split(entries).flatMap { segment -> [[Entry]] in
            if case .turn(let parts) = segment { parts } else { [] }
        }
    }

    private static func split(_ entries: [Entry]) -> [Segment] {
        var segments: [Segment] = []
        var parts: [[Entry]] = []
        var part: [Entry] = []
        func closePart() {
            if !part.isEmpty { parts.append(part) }
            part = []
        }
        func close() {
            closePart()
            if !parts.isEmpty { segments.append(.turn(parts)) }
            parts = []
        }
        for entry in entries {
            if case .native(let native) = entry.body, native.nativeKind == "pi.compaction" {
                close()
                segments.append(.summarised(entry))
                continue
            }
            if entry.userText != nil, !entry.isServerWritten {
                if entry.sent?.steered == true { closePart() } else { close() }
            }
            part.append(entry)
        }
        close()
        return segments
    }
}

/// A message to send again: its text and the images it named.
nonisolated struct RetryMessage: Hashable, Sendable {
    let text: String
    let images: [AttachmentID]
}

/// Appends rows in order and keeps the group count.
nonisolated private struct Builder {
    let questions: [Question]
    /// The rows the person opened in place.
    let expanded: Set<String>
    var rows: [TranscriptRow] = []
    var group = 0
    /// Finished commands of the current group, folded into one row when there are several.
    var commands: [Entry] = []
    /// The first entry of the turn being built: the work log row's way into that turn's steps.
    var turn: EntryID?

    init(questions: [Question], expanded: Set<String>) {
        self.questions = questions
        self.expanded = expanded
    }

    mutating func append(
        _ content: TranscriptRow.Content, id: String, entry: EntryID?, steer: TranscriptRow.Steer? = nil
    ) {
        rows.append(TranscriptRow(id: id, content: content, entry: entry, group: group, turn: turn, steer: steer))
    }

    /// The person's message: under its steer's row ID with the "Steer" badge when the server marked it steered in,
    /// the row ID its bubble had while it waited.
    private mutating func sent(_ entry: Entry, text: String) {
        if let sent = entry.sent, sent.steered {
            let id = TranscriptSteer.rowID(of: sent.operationId)
            append(.user(text: text, images: entry.images), id: id, entry: entry.id, steer: .read)
        } else {
            append(.user(text: text, images: entry.images), id: "u-\(entry.id.rawValue)", entry: entry.id)
        }
    }

    /// A steer the model hasn't read yet, or whose entry hasn't arrived: the person's bubble with its badge.
    mutating func waiting(_ steer: TranscriptSteer, badge: TranscriptRow.Steer) {
        group += 1
        // The type only matters to the server; the bubble fetches an image by its ID.
        let images = steer.images.map { ImageRef(attachmentId: $0, mediaType: .unknown("image")) }
        append(.user(text: steer.text, images: images), id: steer.rowID, entry: nil, steer: badge)
    }

    // MARK: Turns

    /// A finished part of a turn: the person's message or the steer that started it, "Worked for …" when there were
    /// steps, and its final reply.
    mutating func collapsed(_ turn: [Entry]) {
        self.turn = turn.first?.id
        group += 1
        if let first = turn.first, let text = first.userText, !first.isServerWritten {
            sent(first, text: text)
        }
        let lastTool = turn.lastIndex { $0.toolActivity != nil }
        // The same count as the Work log's header, so "Worked for … · N steps" agrees with the log it opens.
        let steps = WorkLogLayout.stepCount(turn)
        if steps > 0, let first = turn.first {
            append(.worked(seconds: WorkLogLayout.seconds(of: turn), steps: steps), id: "w-\(first.id.rawValue)",
                entry: first.id)
        }
        // The person's answers to the agent's questions and secret requests stay visible in a finished turn,
        // after its steps.
        for entry in turn where entry.isServerWritten {
            group += 1
            user(entry, text: entry.userText ?? "")
        }
        let replies = turn.indices.filter { index in
            (lastTool.map { index > $0 } ?? true) && turn[index].assistantText != nil
        }
        if let index = replies.last, let text = turn[index].assistantText {
            group += 1
            append(.reply(text), id: "r-\(turn[index].id.rawValue)", entry: turn[index].id)
        }
    }

    /// A turn still going: every message, step and answer of every part, in order. Each row opens the work log at
    /// its own part.
    mutating func expanded(_ parts: [[Entry]]) {
        for part in parts { expanded(part: part) }
        flush()
    }

    private mutating func expanded(part turn: [Entry]) {
        self.turn = turn.first?.id
        for entry in turn {
            switch entry.body {
            case .message(let message) where message.role.known == .user:
                flush()
                group += 1
                user(entry, text: entry.userText ?? "")
            case .message(let message):
                flush()
                group += 1
                assistant(entry, message.content)
            case .tool(let tool):
                self.tool(entry, tool)
            case .native, .unknown:
                break
            }
        }
        flush()
    }

    /// The streaming reply and the calls running now, after the committed entries.
    mutating func live(_ live: LiveState, committed: Set<ToolCallID>) {
        if let message = live.message {
            group += 1
            if let text = message.content.text {
                append(.reply(text), id: "live-message", entry: nil)
            } else if let thought = message.content.latestReasoning {
                append(.thought(.init(text: thought, isLive: true)), id: "live-message", entry: nil)
            }
        }
        for tool in live.tools where !committed.contains(tool.id) {
            guard let summary = ToolSummary(tool) else { continue }
            let id = "live-\(tool.id.rawValue)"
            if tool.isUncertain {
                append(.uncertain(command: summary.runningText), id: id, entry: nil)
            } else {
                append(.running(summary), id: id, entry: nil)
            }
        }
    }

    // MARK: Entries

    private mutating func user(_ entry: Entry, text: String) {
        let id = "u-\(entry.id.rawValue)"
        if let outcome = SecretRequestOutcomes.pair(for: text) {
            return append(.answers([outcome]), id: id, entry: entry.id)
        }
        guard QuestionAnswers.isAnswer(text) else { return sent(entry, text: text) }
        if let pairs = QuestionAnswers.pairs(for: text, in: questions) {
            append(.answers(pairs), id: id, entry: entry.id)
        } else {
            append(.user(text: text, images: entry.images), id: id, entry: entry.id)
        }
    }

    private mutating func assistant(_ entry: Entry, _ content: [ContentBlock]) {
        if let reasoning = content.reasoning {
            let id = "t-\(entry.id.rawValue)"
            let thought = TranscriptRow.Thought(text: reasoning, isLive: false, isExpanded: expanded.contains(id))
            append(.thought(thought), id: id, entry: entry.id)
        }
        if let text = content.text {
            append(.reply(text), id: "r-\(entry.id.rawValue)", entry: entry.id)
        }
    }

    private mutating func tool(_ entry: Entry, _ tool: ToolActivity) {
        guard let summary = ToolSummary(tool) else { return }
        let id = "x-\(entry.id.rawValue)"
        if tool.isUncertain {
            flush()
            append(.uncertain(command: summary.runningText), id: id, entry: entry.id)
        } else if !tool.isSettled {
            flush()
            append(.running(summary), id: id, entry: entry.id)
        } else if summary.isCommand {
            commands.append(entry)
        } else {
            flush()
            append(.tool(summary), id: id, entry: entry.id)
        }
    }

    private mutating func flush() {
        defer { commands = [] }
        guard let first = commands.first else { return }
        if commands.count == 1, let tool = first.toolActivity, let summary = ToolSummary(tool) {
            append(.tool(summary), id: "x-\(first.id.rawValue)", entry: first.id)
        } else {
            append(.commands(count: commands.count), id: "c-\(first.id.rawValue)", entry: first.id)
        }
    }
}

nonisolated fileprivate extension Entry {
    var toolActivity: ToolActivity? {
        if case .tool(let tool) = body { tool } else { nil }
    }

    /// How a message the person sent reached the agent, as the server marked it.
    var sent: Entry.Message.Sent? {
        if case .message(let message) = body { message.sent } else { nil }
    }

    /// The text of a message the person (or the server, for an answer) sent.
    var userText: String? {
        guard case .message(let message) = body, message.role.known == .user else { return nil }
        return message.content.text ?? ""
    }

    /// The text of an assistant message, when it has any.
    var assistantText: String? {
        guard case .message(let message) = body, message.role.known == .assistant else { return nil }
        return message.content.text
    }

    var images: [ImageRef] {
        guard case .message(let message) = body else { return [] }
        return message.content.compactMap { if case .image(let image) = $0 { image } else { nil } }
    }
}

nonisolated fileprivate extension [ContentBlock] {
    /// The text blocks joined, or nil when there are none with text.
    var text: String? {
        let parts = compactMap { block -> String? in
            if case .text(let text) = block, !text.isEmpty { text } else { nil }
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    /// The reasoning blocks joined, empty when every one is (redacted thinking); nil when there are none.
    var reasoning: String? {
        let parts = compactMap { block -> String? in if case .reasoning(let text) = block { text } else { nil } }
        return parts.isEmpty ? nil : parts.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// The newest reasoning block with words in it, the one the model is writing now; empty when it is redacted.
    var latestReasoning: String? {
        let parts = compactMap { block -> String? in if case .reasoning(let text) = block { text } else { nil } }
        return parts.isEmpty ? nil : parts.last { !$0.isEmpty } ?? ""
    }
}

nonisolated fileprivate extension ToolActivity {
    var isUncertain: Bool {
        if case .uncertain = outcome { true } else { false }
    }

    /// Finished, so it can be folded into "Ran 3 commands".
    var isSettled: Bool {
        switch outcome {
        case .succeeded, .failed, .interrupted, .unavailable: true
        case .pending, .running, .uncertain, .unknown: false
        }
    }
}

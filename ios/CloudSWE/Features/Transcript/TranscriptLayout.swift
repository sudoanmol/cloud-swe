import Foundation

/// Turns what a `ConversationStore` holds into the chat screen's rows. Pure, so the rules are tested without a view.
///
/// The transcript is read as turns: a message the person sent and everything up to the next one. A turn that is still
/// going shows every step (09). A finished turn folds its steps into "Worked for 6m 12s · 14 steps" and shows only its
/// final reply (13). A compaction marker (`pi.compaction`) ends a turn and draws "Earlier messages summarised" (13i).
nonisolated enum TranscriptLayout {
    private enum Segment {
        case turn([Entry])
        case summarised(Entry)
    }

    /// - Parameter liveStarts: when this phone first saw each live tool call, since the live layer has no start time.
    static func rows(
        entries: [Entry], live: LiveState, session: Session?, liveStarts: [ToolCallID: Date] = [:]
    ) -> [TranscriptRow] {
        let segments = split(entries)
        let expandsLastTurn = isActive(session: session, live: live)
        let lastTurn = segments.lastIndex { if case .turn = $0 { true } else { false } }
        var builder = Builder(questions: session?.questions ?? [])

        for (index, segment) in segments.enumerated() {
            switch segment {
            case .summarised(let entry):
                builder.append(.summarised, id: "s-\(entry.id.rawValue)", entry: entry.id)
            case .turn(let turn):
                if expandsLastTurn && index == lastTurn {
                    builder.expanded(turn)
                } else {
                    builder.collapsed(turn)
                }
            }
        }

        let turnStart = lastTurn.flatMap { index -> Date? in
            if case .turn(let turn) = segments[index] { turn.first?.createdAt } else { nil }
        }
        if expandsLastTurn {
            builder.live(live, committed: Set(entries.compactMap(\.toolActivity?.id)), starts: liveStarts)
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
        return builder.rows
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

    /// The newest user-role message: the person's own, or the server's answer to a question. The chat follows it to
    /// the bottom when a new one lands.
    static func newestOwnMessage(in entries: [Entry]) -> EntryID? {
        entries.last { $0.userText != nil }?.id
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

    /// The turns of a chat, oldest first, split the way the transcript splits them: a new turn starts at each message
    /// the person sent that isn't a question's answer, and a compaction marker ends one (and is in none). The work
    /// log reads turns from here too, so its header always says what the transcript's line for the same turn says.
    static func turns(_ entries: [Entry]) -> [[Entry]] {
        split(entries).compactMap { if case .turn(let turn) = $0 { turn } else { nil } }
    }

    private static func split(_ entries: [Entry]) -> [Segment] {
        var segments: [Segment] = []
        var turn: [Entry] = []
        func close() {
            if !turn.isEmpty { segments.append(.turn(turn)) }
            turn = []
        }
        for entry in entries {
            if case .native(let native) = entry.body, native.nativeKind == "pi.compaction" {
                close()
                segments.append(.summarised(entry))
                continue
            }
            if let text = entry.userText, !Entry.isServerWritten(text) { close() }
            turn.append(entry)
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
    var rows: [TranscriptRow] = []
    var group = 0
    /// Finished commands of the current group, folded into one row when there are several.
    var commands: [Entry] = []
    /// The first entry of the turn being built: the work log row's way into that turn's steps.
    var turn: EntryID?

    init(questions: [Question]) {
        self.questions = questions
    }

    mutating func append(_ content: TranscriptRow.Content, id: String, entry: EntryID?) {
        rows.append(TranscriptRow(id: id, content: content, entry: entry, group: group, turn: turn))
    }

    // MARK: Turns

    /// A finished turn: the person's message, "Worked for …" when there were steps, and the final reply.
    mutating func collapsed(_ turn: [Entry]) {
        self.turn = turn.first?.id
        group += 1
        if let first = turn.first, let text = first.userText, !Entry.isServerWritten(text) {
            append(.user(text: text, images: first.images), id: "u-\(first.id.rawValue)", entry: first.id)
        }
        let lastTool = turn.lastIndex { $0.toolActivity != nil }
        // The same count as the Work log's header, so "Worked for … · N steps" agrees with the log it opens.
        let steps = WorkLogLayout.stepCount(turn)
        if steps > 0, let first = turn.first {
            append(.worked(seconds: WorkLogLayout.seconds(of: turn), steps: steps), id: "w-\(first.id.rawValue)",
                entry: first.id)
        }
        // The person's answers to the agent's questions and secret requests stay visible in a finished turn (10b),
        // after its steps.
        for entry in turn where entry.userText.map(Entry.isServerWritten) == true {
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

    /// A turn still going: every message, step and answer in order.
    mutating func expanded(_ turn: [Entry]) {
        self.turn = turn.first?.id
        for (index, entry) in turn.enumerated() {
            switch entry.body {
            case .message(let message) where message.role.known == .user:
                flush()
                group += 1
                user(entry, text: entry.userText ?? "")
            case .message(let message):
                flush()
                group += 1
                let previous = index > 0 ? turn[index - 1].createdAt : nil
                assistant(entry, message.content, after: previous)
            case .tool(let tool):
                self.tool(entry, tool)
            case .native, .unknown:
                break
            }
        }
        flush()
    }

    /// The streaming reply and the calls running now, after the committed entries.
    mutating func live(_ live: LiveState, committed: Set<ToolCallID>, starts: [ToolCallID: Date]) {
        if let message = live.message {
            group += 1
            let text = message.content.text
            if let text {
                append(.reply(text), id: "live-message", entry: nil)
            } else if message.content.contains(where: \.isReasoning) {
                append(.thinking, id: "live-message", entry: nil)
            }
        }
        for tool in live.tools where !committed.contains(tool.id) {
            guard let summary = ToolSummary(tool) else { continue }
            let id = "live-\(tool.id.rawValue)"
            if tool.isUncertain {
                append(.uncertain(command: summary.runningText), id: id, entry: nil)
            } else {
                append(.running(summary, startedAt: starts[tool.id]), id: id, entry: nil)
            }
        }
    }

    // MARK: Entries

    private mutating func user(_ entry: Entry, text: String) {
        let id = "u-\(entry.id.rawValue)"
        if let outcome = SecretRequestOutcomes.pair(for: text) {
            return append(.answers([outcome]), id: id, entry: entry.id)
        }
        guard QuestionAnswers.isAnswer(text) else {
            return append(.user(text: text, images: entry.images), id: id, entry: entry.id)
        }
        if let pairs = QuestionAnswers.pairs(for: text, in: questions) {
            append(.answers(pairs), id: id, entry: entry.id)
        } else {
            append(.user(text: text, images: entry.images), id: id, entry: entry.id)
        }
    }

    private mutating func assistant(_ entry: Entry, _ content: [ContentBlock], after previous: Date?) {
        if content.contains(where: \.isReasoning) {
            let seconds = previous.map { Int(entry.createdAt.timeIntervalSince($0).rounded()) }
            append(.thought(seconds: seconds.flatMap { $0 > 0 ? $0 : nil }), id: "t-\(entry.id.rawValue)",
                entry: entry.id)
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
            append(.running(summary, startedAt: entry.createdAt), id: id, entry: entry.id)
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

    /// The text of a message the person (or the server, for an answer) sent.
    var userText: String? {
        guard case .message(let message) = body, message.role.known == .user else { return nil }
        return message.content.text ?? ""
    }

    /// A user-role message the server wrote for the person: a question's answer or a secret request's outcome. It
    /// belongs to the turn that asked, so it never starts a turn of its own.
    static func isServerWritten(_ text: String) -> Bool {
        QuestionAnswers.isAnswer(text) || SecretRequestOutcomes.isOutcome(text)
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
}

nonisolated fileprivate extension ContentBlock {
    var isReasoning: Bool {
        if case .reasoning = self { true } else { false }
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

import Foundation

/// A chat's rows, kept so that a change costs what changed and not the whole chat: a streamed word builds only what
/// comes after the running turn's last words, and a finished turn is built once.
///
/// The transcript is read as turns: a message the person sent and everything up to the next one (`TranscriptBuilder`).
/// A message steered into the running turn stays in it. A compaction marker ends a turn.
///
/// It returns exactly what a new `TranscriptRows` would for the same values: `TranscriptRowsTests` checks that
/// after every step of a chat.
nonisolated final class TranscriptRows {
    /// How many turns were built from their entries, and not taken from what was kept. Tests count it.
    private(set) var turnsBuilt = 0

    private struct Inputs: Equatable {
        let entries: [Entry]
        let live: LiveState
        let session: Session?
        let steers: [TranscriptSteer]
        let expanded: Set<String>
        /// Changes only with `entries`, as an entry arrives: kept rows built from the same entries stay right.
        let streamed: [EntryID: Date]
    }

    /// Where a turn stands, which decides how its rows are built.
    private enum Stage: Equatable {
        case finished(stopped: Bool)
        /// With its clock line.
        case running(TranscriptRow)
    }

    /// A turn's rows and what they were built from. Of a running turn, only the entries up to its last words, whose
    /// rows no later entry changes.
    private struct Turn {
        let entries: [Entry]
        let stage: Stage
        let questions: [Question]
        let asked: [String: Bool]
        let rows: [TranscriptRow]
    }

    /// All that a streamed word leaves as it was.
    private struct Committed {
        let entries: [Entry]
        let questions: [Question]
        let expanded: Set<String>
        let isActive: Bool
        let isStopped: Bool
        var rows: [TranscriptRow] = []
        /// The running turn's rows after its last words, before they are grouped with the live layer's.
        var tail: [TranscriptRow] = []
        /// The running turn's clock line, while no committed row is above it.
        var clock: TranscriptRow?
        var calls: Set<ToolCallID> = []
        var sent: Set<OperationID> = []
    }

    private var last: (inputs: Inputs, rows: [TranscriptRow])?
    private var committed: Committed?
    private var turns: [EntryID: Turn] = [:]

    /// - Parameters:
    ///   - steers: messages sent into a running turn that the phone shows before their entries. One without its entry
    ///     yet is a bubble after the live rows; its entry, found by operation ID, takes its place.
    ///   - expanded: the IDs of the rows the person opened in place.
    ///   - streamed: the agent's messages the app watched stream. Each one's words keep the row they streamed in.
    func rows(
        entries: [Entry], live: LiveState, session: Session?, steers: [TranscriptSteer] = [],
        expanded: Set<String> = [], streamed: [EntryID: Date] = [:]
    ) -> [TranscriptRow] {
        let inputs = Inputs(
            entries: entries, live: live, session: session, steers: steers, expanded: expanded, streamed: streamed)
        if let last, last.inputs == inputs { return last.rows }
        let rows = build(inputs)
        last = (inputs, rows)
        return rows
    }

    private func build(_ inputs: Inputs) -> [TranscriptRow] {
        let live = inputs.live
        let isActive = TranscriptLayout.isActive(session: inputs.session, live: live)
        let committed = committed(inputs, isActive: isActive)
        var rows = committed.rows
        if isActive {
            var builder = builder(inputs)
            let work =
                committed.tail
                + builder.rows(
                    of: live, committed: committed.calls,
                    sandboxIsStarting: inputs.session?.workspace.state.known == .starting)
            rows += builder.running(work, clock: committed.clock)
        }
        for steer in inputs.steers where !committed.sent.contains(steer.operationId) {
            if let row = steer.row(isActive: isActive) { rows.append(row) }
        }
        if let session = inputs.session {
            // "Thinking" only when the bottom of the chat shows nothing at work: a steer waiting under a running call
            // still gets it.
            let line = TranscriptLayout.statusLine(session: session, live: live)
            let isWaiting = if case .waiting = line { true } else { false }
            if isActive || isWaiting || session.compaction != nil, line != .thinking || rows.last?.isLive != true {
                rows.append(TranscriptRow(id: "status", content: .status(line), entry: nil))
            }
            if case .failed(let failure) = session.run {
                rows.append(
                    TranscriptRow(id: "failure-\(failure.runId)", content: .failure(.init(failure.code.known)), entry: nil))
            }
        }
        // Steers the model reads together sit together, as messages sent one after another do in a messenger.
        for index in rows.indices.dropLast() where rows[index].steer != nil {
            rows[index].joinsNextSteer = rows[index].steer == rows[index + 1].steer
        }
        return rows
    }

    private func builder(_ inputs: Inputs) -> TranscriptBuilder {
        TranscriptBuilder(
            questions: inputs.session?.questions ?? [], expanded: inputs.expanded, streamed: inputs.streamed)
    }

    private func committed(_ inputs: Inputs, isActive: Bool) -> Committed {
        let entries = inputs.entries
        let isStopped = if case .cancelled = inputs.session?.run { true } else { false }
        let questions = inputs.session?.questions ?? []
        if let committed, committed.isActive == isActive, committed.isStopped == isStopped,
            committed.questions == questions, committed.expanded == inputs.expanded, committed.entries == entries
        {
            return committed
        }

        var made = Committed(
            entries: entries, questions: questions, expanded: inputs.expanded, isActive: isActive, isStopped: isStopped)
        // Turns that are gone, as after a rewind, are let go.
        let held = turns
        turns = [:]
        let parts = entries.cut { $0.startsTurn || $0.isSummary }
        let lastTurn = parts.lastIndex { $0.contains { !$0.isSummary } }
        for (index, part) in parts.enumerated() {
            var turn = part
            if let summary = part.first, summary.isSummary {
                made.rows.append(TranscriptRow(id: "s-\(summary.id)", content: .summarised, entry: summary.id))
                turn = part.dropFirst()
            }
            // A run that goes on after a compaction marker has its next entry under the marker: everything above the
            // marker is done.
            if isActive, index == parts.count - 1, let first = turn.first {
                let end = turn.lastIndex(where: \.endsWork).map { $0 + 1 } ?? turn.startIndex
                let since = TranscriptTiming.clockStart(of: turn) ?? first.createdAt
                let clock = TranscriptRow(
                    id: TranscriptBuilder.foldID(first), content: .fold(.init(kind: .working(since: since))),
                    entry: first.id)
                let rows = rows(of: turn[..<end], .running(clock), held: held, inputs)
                made.rows += rows
                made.tail = turn[end...].flatMap(builder(inputs).rows(of:))
                made.clock = rows.contains(clock) ? nil : clock
            } else {
                made.rows += rows(of: turn, .finished(stopped: isStopped && index == lastTurn), held: held, inputs)
            }
        }
        if isActive { made.calls = Set(entries.compactMap(\.callID)) }
        made.sent = Set(entries.compactMap(\.sent?.operationId))
        committed = made
        return made
    }

    private func rows(
        of entries: ArraySlice<Entry>, _ stage: Stage, held: [EntryID: Turn], _ inputs: Inputs
    ) -> [TranscriptRow] {
        guard let first = entries.first?.id else { return [] }
        var builder = builder(inputs)
        if let turn = held[first], turn.stage == stage, turn.questions == builder.questions,
            turn.entries.elementsEqual(entries), turn.asked.allSatisfy({ inputs.expanded.contains($0) == $1 })
        {
            turns[first] = turn
            return turn.rows
        }
        turnsBuilt += 1
        let entries = Array(entries)
        let rows: [TranscriptRow]
        switch stage {
        case .finished(let stopped):
            rows = builder.finished(entries, stopped: stopped)
        case .running(let clock):
            let settled = entries.flatMap(builder.rows(of:))
            rows = builder.running(settled, clock: settled.allSatisfy(\.isMessage) ? nil : clock)
        }
        turns[first] = Turn(
            entries: entries, stage: stage, questions: builder.questions, asked: builder.asked, rows: rows)
        return rows
    }
}

/// The rules of the transcript that need no entries built.
nonisolated enum TranscriptLayout {
    /// A run is going, or the live layer holds something: the last turn shows its steps.
    static func isActive(session: Session?, live: LiveState) -> Bool {
        if live.message != nil || !live.tools.isEmpty { return true }
        switch session?.run {
        case .running, .cancelling, .retrying, .uncertain: return true
        default: return false
        }
    }

    static func statusLine(session: Session, live: LiveState) -> TranscriptRow.StatusLine {
        if session.compaction != nil { return .compacting }
        switch session.run {
        case .retrying(let retrying): return .retrying(retrying.code, at: retrying.nextAttemptAt)
        case .uncertain: return .checking
        case .cancelling: return .stopping
        case .waiting(let waiting): return .waiting(waiting.for)
        default: break
        }
        if live.tools.contains(where: { if case .uncertain = $0.outcome { true } else { false } }) { return .checking }
        return .thinking
    }

    /// What "Try again" on a failed run sends: the person's newest message, as a new message under a new operation ID.
    /// There is no retry route, and the failed run's message was admitted and ended, so sending it again is not a
    /// repeat of the old request. Its images are named by their IDs again: the server keeps them for the session's life.
    ///
    /// Nil when the person wrote nothing, or the newest user message is the server's (a question's answer, or a secret
    /// request's outcome): that is what started the failed run, and resending an older instruction would repeat
    /// finished work. The caller sends "Try again." instead.
    static func retryMessage(in entries: [Entry]) -> RetryMessage? {
        guard let message = entries.last(where: \.isFromUser)?.message, message.sent != nil,
            let text = message.content.text, text.trimmedOrNil != nil
        else { return nil }
        return RetryMessage(text: text, images: message.content.images.map(\.attachmentId))
    }
}

/// A message to send again: its text and the images it named.
nonisolated struct RetryMessage: Hashable, Sendable {
    let text: String
    let images: [AttachmentID]
}

nonisolated fileprivate extension Entry {
    var callID: ToolCallID? {
        if case .tool(let tool) = body { tool.id } else { nil }
    }
}

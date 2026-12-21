import Foundation

/// A chat's rows, built by `TranscriptLayout`'s rules and kept, so a change costs what changed and not the whole
/// chat. A streamed word rebuilds only the rows after the running turn's last message; a new entry also compares
/// the held entries with the new ones, which is quick because they share their text; a finished turn is folded
/// once and reused until one of its entries, or a row the person opened in it, changes.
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

    /// What one set of entries works out to, whatever the live layer and the session say.
    private struct Split {
        let entries: [Entry]
        let segments: [TranscriptLayout.Segment]
        /// The last turn's place in `segments`.
        let lastTurn: Int?
        /// Bumped for each new set of entries: a kept turn checked against these entries carries it.
        let stamp: Int
        var committed: Set<ToolCallID>?
        var arrived: Set<OperationID>?
        var clockStart: Date??
    }

    /// Rows that stay right while their entries, and every row the build asked about, stay as they were.
    private struct Kept {
        var entries: [Entry]
        var rows: [TranscriptRow]
        var asked: [String]
        var open: Set<String>
        var stamp: Int

        init(entries: [Entry], builder: TranscriptBuilder, expanded: Set<String>, stamp: Int) {
            self.entries = entries
            rows = builder.rows
            asked = builder.asked
            open = Set(builder.asked.filter(expanded.contains))
            self.stamp = stamp
        }

        func holds(_ slice: ArraySlice<Entry>, stamp: Int, expanded: Set<String>) -> Bool {
            guard self.stamp == stamp || entries.elementsEqual(slice) else { return false }
            if expanded.isEmpty { return open.isEmpty }
            return asked.allSatisfy { expanded.contains($0) == open.contains($0) }
        }
    }

    private struct FinishedTurn {
        var kept: Kept
        let stopped: Bool
        let questions: [Question]
    }

    /// The running turn up to its last message: rows that entries landing after it can't change.
    private struct RunningTurn {
        let first: EntryID
        var kept: Kept
        let clock: Date?
        let questions: [Question]
        /// The "Working for …" line is among the kept rows.
        let holdsFold: Bool
        /// The items of the entries after the kept ones, while the entries are the same.
        var tail: [TranscriptBuilder.Item]?
    }

    /// The rows of the segments before `end`.
    private struct Head {
        let rows: [TranscriptRow]
        let stamp: Int
        let end: Int
        let expanded: Set<String>
        let questions: [Question]
    }

    private var last: (inputs: Inputs, rows: [TranscriptRow])?
    private var split: Split?
    private var stamp = 0
    /// The stamp `finished` was last cleared of other entries' turns at.
    private var pruned = 0
    private var finished: [EntryID: FinishedTurn] = [:]
    private var running: RunningTurn?
    private var head: Head?

    /// The rows, as `TranscriptLayout.rows` documents them.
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
        var split = split(for: inputs.entries)
        defer { self.split = split }
        let entries = split.entries
        let session = inputs.session
        let questions = session?.questions ?? []
        let isActive = TranscriptLayout.isActive(session: session, live: inputs.live)

        // A run that goes on after a compaction marker has its next entry under the marker, so its live rows go there
        // too, and everything above the marker is done.
        var openTurn = split.lastTurn
        if isActive, case .summarised? = split.segments.last { openTurn = nil }

        var rows = headRows(
            split, upTo: openTurn ?? split.segments.count, questions: questions, expanded: inputs.expanded,
            streamed: inputs.streamed)
        if let lastTurn = openTurn, case .turn(let range) = split.segments[lastTurn] {
            if isActive {
                rows += runningRows(range, in: &split, inputs: inputs, questions: questions)
            } else {
                running = nil
                rows += finishedRows(
                    range, of: split, stopped: session?.run.isCancelled == true, questions: questions,
                    expanded: inputs.expanded, streamed: inputs.streamed)
            }
            // Only compaction markers can follow the last turn.
            for case .summarised(let index) in split.segments[(lastTurn + 1)...] {
                rows.append(Self.summarised(entries[index]))
            }
        } else if isActive {
            // Before the first turn, or right under a marker, there is no turn to hold the live layer: it stands alone.
            running = nil
            let committed = Set(entries.compactMap(\.toolActivity?.id))
            var builder = TranscriptBuilder(questions: questions, expanded: inputs.expanded)
            builder.expanded(
                TranscriptBuilder.items(inputs.live, committed: committed, streamed: inputs.streamed), clock: nil)
            rows += builder.rows
        }

        if !inputs.steers.isEmpty {
            let arrived = split.arrived ?? Set(entries.compactMap { $0.sent?.operationId })
            split.arrived = arrived
            var builder = TranscriptBuilder(questions: questions, expanded: inputs.expanded)
            for steer in inputs.steers where !arrived.contains(steer.operationId) {
                guard let badge = steer.badge(isActive: isActive) else { continue }
                builder.waiting(steer, badge: badge)
            }
            rows += builder.rows
        }
        if let session {
            // "Thinking" only when the bottom of the chat shows nothing at work: a steer waiting under a running call
            // still gets it.
            let line = TranscriptLayout.statusLine(session: session, live: inputs.live)
            if isActive || session.compaction != nil, line != .thinking || rows.last?.isLive != true {
                rows.append(TranscriptRow(id: "status", content: .status(line), entry: nil))
            }
            if case .failed(let failure) = session.run {
                rows.append(
                    TranscriptRow(
                        id: "failure-\(failure.runId.rawValue)", content: .failure(TranscriptRow.RunFailure(failure)),
                        entry: nil))
            }
        }
        TranscriptLayout.club(&rows)
        // Turns that are gone, as after a rewind, are let go.
        if pruned != split.stamp {
            finished = finished.filter { $0.value.kept.stamp == split.stamp }
            pruned = split.stamp
        }
        return rows
    }

    // MARK: Entries

    private func split(for entries: [Entry]) -> Split {
        if let split, split.entries == entries { return split }
        stamp += 1
        let segments = TranscriptLayout.split(entries)
        let lastTurn = segments.lastIndex { if case .turn = $0 { true } else { false } }
        return Split(entries: entries, segments: segments, lastTurn: lastTurn, stamp: stamp)
    }

    private static func summarised(_ entry: Entry) -> TranscriptRow {
        TranscriptRow(id: "s-\(entry.id.rawValue)", content: .summarised, entry: entry.id)
    }

    // MARK: Finished turns

    /// The rows of the first `end` segments: all of them before the last turn, or every one when a run goes on under a
    /// marker. They are finished turns and compaction markers.
    private func headRows(
        _ split: Split, upTo end: Int, questions: [Question], expanded: Set<String>, streamed: [EntryID: Date]
    ) -> [TranscriptRow] {
        if let head, head.stamp == split.stamp, head.end == end, head.expanded == expanded, head.questions == questions {
            return head.rows
        }
        var rows: [TranscriptRow] = []
        for segment in split.segments[..<end] {
            switch segment {
            case .summarised(let index):
                rows.append(Self.summarised(split.entries[index]))
            case .turn(let range):
                rows += finishedRows(
                    range, of: split, stopped: false, questions: questions, expanded: expanded, streamed: streamed)
            }
        }
        head = Head(rows: rows, stamp: split.stamp, end: end, expanded: expanded, questions: questions)
        return rows
    }

    private func finishedRows(
        _ range: Range<Int>, of split: Split, stopped: Bool, questions: [Question], expanded: Set<String>,
        streamed: [EntryID: Date]
    ) -> [TranscriptRow] {
        let slice = split.entries[range]
        let first = split.entries[range.lowerBound].id
        if var turn = finished[first], turn.stopped == stopped, turn.questions == questions,
            turn.kept.holds(slice, stamp: split.stamp, expanded: expanded)
        {
            if turn.kept.stamp != split.stamp {
                turn.kept.stamp = split.stamp
                finished[first] = turn
            }
            return turn.kept.rows
        }
        turnsBuilt += 1
        let turn = Array(slice)
        var builder = TranscriptBuilder(questions: questions, expanded: expanded, streamed: streamed)
        builder.folded(turn, stopped: stopped)
        finished[first] = FinishedTurn(
            kept: Kept(entries: turn, builder: builder, expanded: expanded, stamp: split.stamp), stopped: stopped,
            questions: questions)
        return builder.rows
    }

    // MARK: The running turn

    /// A turn still going, in two parts. The entries up to the last one that ends the work before it (the
    /// person's message, or the agent's words) make rows nothing after them changes, so those are kept. The entries
    /// after it and the live layer are built each time.
    private func runningRows(
        _ range: Range<Int>, in split: inout Split, inputs: Inputs, questions: [Question]
    ) -> [TranscriptRow] {
        let entries = split.entries
        let first = entries[range.lowerBound].id
        let since: Date?
        if let known = split.clockStart {
            since = known
        } else {
            since = TranscriptTiming.clockStart(of: Array(entries[range]))
            split.clockStart = .some(since)
        }
        let clock = since.map { (first: first, since: $0) }

        let cut = entries[range].lastIndex(where: TranscriptBuilder.endsWork).map { $0 + 1 } ?? range.lowerBound
        let settled = entries[range.lowerBound..<cut]
        var turn: RunningTurn
        if let running, running.clock == since, running.questions == questions,
            running.first == first,
            running.kept.holds(settled, stamp: split.stamp, expanded: inputs.expanded)
        {
            turn = running
            if turn.kept.stamp != split.stamp {
                turn.kept.stamp = split.stamp
                turn.tail = nil
            }
        } else {
            turnsBuilt += 1
            let items = TranscriptBuilder.items(settled, streamed: inputs.streamed)
            let holdsFold = clock != nil && items.contains { !$0.isMessage }
            var builder = TranscriptBuilder(questions: questions, expanded: inputs.expanded)
            builder.expanded(items, clock: holdsFold ? clock : nil)
            turn = RunningTurn(
                first: first,
                kept: Kept(entries: Array(settled), builder: builder, expanded: inputs.expanded, stamp: split.stamp),
                clock: since, questions: questions, holdsFold: holdsFold)
        }

        let tail = turn.tail ?? TranscriptBuilder.items(entries[cut..<range.upperBound], streamed: inputs.streamed)
        turn.tail = tail
        running = turn
        var committed: Set<ToolCallID> = []
        if !inputs.live.tools.isEmpty {
            committed = split.committed ?? Set(entries.compactMap(\.toolActivity?.id))
            split.committed = committed
        }
        var builder = TranscriptBuilder(questions: questions, expanded: inputs.expanded)
        builder.expanded(
            tail + TranscriptBuilder.items(inputs.live, committed: committed, streamed: inputs.streamed),
            clock: turn.holdsFold ? nil : clock)
        return turn.kept.rows + builder.rows
    }
}

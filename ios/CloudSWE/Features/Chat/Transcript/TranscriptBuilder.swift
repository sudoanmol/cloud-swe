import Foundation

/// Makes one turn's rows from its entries.
///
/// Only the person's messages and the agent's answers are content; everything else the agent did is quiet work. Two
/// calls or more with no words between them are one line, "Read 3 files and ran 2 commands", that opens in place to its
/// thoughts and calls. A finished turn folds its work into "Worked for 2m 14s", which opens in place too.
nonisolated struct TranscriptBuilder {
    /// The rows the person opened in place.
    let expanded: Set<String>
    /// The agent's messages the app watched stream (`ConversationState.streamed`).
    let streamed: [EntryID: Date]
    /// Every row this build asked `expanded` about, and the answer. Rows built from the same entries stay right for as
    /// long as the answers are the same (`TranscriptRows`).
    private(set) var asked: [String: Bool] = [:]

    /// The row a streamed message has from its first word to the end of its turn: its entry's row takes the same ID,
    /// so the transcript keeps it where it was. Under a new ID the scroll view dropped the row it had drawn and
    /// measured, and with a long answer the only one on screen, for an estimate; the transcript then went blank (ANM-63).
    static func streamedID(_ start: Date) -> String {
        "live-\(Int64((start.timeIntervalSince1970 * 1000).rounded()))"
    }

    static func foldID(_ entry: Entry) -> String { "fold-\(entry.id)" }

    private mutating func isOpen(_ id: String) -> Bool {
        let isOpen = expanded.contains(id)
        asked[id] = isOpen
        return isOpen
    }

    // MARK: Turns

    /// A finished turn: the person's messages, the answers, and each run's last words, with the rest of each run's
    /// work folded where it began. A message steered into a run stays out of the fold and splits it: the work after it
    /// folds under "Continued for …".
    ///
    /// - Parameter stopped: the person stopped this turn's last run.
    mutating func finished(_ turn: [Entry], stopped: Bool) -> [TranscriptRow] {
        let runs = turn.cut(before: \.isServerWritten)
        var rows: [TranscriptRow] = []
        for (index, run) in runs.enumerated() { rows += folded(run, stopped: stopped && index == runs.count - 1) }
        return grouped(rows)
    }

    private mutating func folded(_ run: ArraySlice<Entry>, stopped: Bool) -> [TranscriptRow] {
        let parts = run.cut { $0.sent?.steered == true }
        let partRows = parts.map { $0.flatMap(rows(of:)) }
        // The run's last words stay out: the answer, or why it stopped to ask.
        let lastWords = partRows.joined().last(where: \.isReply)?.id
        var folded: [TranscriptRow] = []
        for (index, (part, rows)) in zip(parts, partRows).enumerated() {
            let hides = { (row: TranscriptRow) in row.folds && row.id != lastWords }
            guard let first = part.first, let start = rows.firstIndex(where: hides) else {
                folded += rows
                continue
            }
            let kind: TranscriptRow.Fold.Kind =
                if index > 0 {
                    .continued(seconds: TranscriptTiming.seconds(of: part))
                } else if stopped {
                    .stopped(seconds: TranscriptTiming.seconds(of: run))
                } else {
                    .worked(seconds: TranscriptTiming.seconds(of: run))
                }
            let id = Self.foldID(first)
            let isExpanded = isOpen(id)
            folded += rows[..<start]
            folded.append(
                TranscriptRow(id: id, content: .fold(.init(kind: kind, isExpanded: isExpanded)), entry: first.id))
            folded += rows[start...].filter { isExpanded || !hides($0) }
        }
        return folded
    }

    /// Rows of a turn still going, with its clock line where its work starts.
    mutating func running(_ rows: [TranscriptRow], clock: TranscriptRow?) -> [TranscriptRow] {
        var rows = rows
        if let clock { rows.insert(clock, at: rows.firstIndex { !$0.isMessage } ?? rows.endIndex) }
        return grouped(rows)
    }

    private mutating func grouped(_ rows: [TranscriptRow]) -> [TranscriptRow] {
        var grouped: [TranscriptRow] = []
        var work: [TranscriptRow] = []
        for row in rows {
            switch row.content {
            case .thought, .tool:
                work.append(row)
            default:
                grouped += group(work)
                grouped.append(opened(row))
                work = []
            }
        }
        return grouped + group(work)
    }

    private mutating func group(_ work: [TranscriptRow]) -> [TranscriptRow] {
        let calls = work.compactMap { row in if case .tool(let call) = row.content { call.summary } else { nil } }
        guard calls.count > 1, let first = work.first(where: \.isCall), let last = calls.last else {
            return work.map { opened($0) }
        }
        var activity: String?
        var thought: String?
        switch work.last(where: \.isLive)?.content {
        case .thought(let live):
            activity = "Thinking"
            thought = live.line.isEmpty ? nil : live.line
        case .tool(let live):
            activity = live.summary.activeText
        default:
            break
        }
        let id = "g-\(first.id.dropFirst("x-".count))"
        let isExpanded = isOpen(id)
        let group = TranscriptRow.ToolGroup(
            summary: ToolGroupSummary.sentence(calls), count: calls.count, activity: activity, thought: thought,
            failed: last.failed, isExpanded: isExpanded)
        let line = TranscriptRow(id: id, content: .group(group), entry: first.entry)
        return isExpanded ? [line] + work.map { opened($0) } : [line]
    }

    /// A thought or a note, open if the person opened it.
    private mutating func opened(_ row: TranscriptRow) -> TranscriptRow {
        switch row.content {
        case .thought(var thought):
            thought.isExpanded = isOpen(row.id)
            return TranscriptRow(id: row.id, content: .thought(thought), entry: row.entry)
        case .note(var note):
            note.isExpanded = isOpen(row.id)
            return TranscriptRow(id: row.id, content: .note(note), entry: row.entry)
        default:
            return row
        }
    }

    // MARK: Entries

    /// One entry's rows, before its work is grouped or folded.
    func rows(of entry: Entry) -> [TranscriptRow] {
        switch entry.body {
        case .message(let message) where message.role.known == .user:
            return [row(of: message, in: entry)]
        case .message(let message):
            var rows: [TranscriptRow] = []
            if let reasoning = message.content.reasoning {
                let thought = TranscriptRow.Thought(text: reasoning, isLive: false)
                rows.append(TranscriptRow(id: "t-\(entry.id)", content: .thought(thought), entry: entry.id))
            }
            if let text = message.content.text {
                let id = streamed[entry.id].map(Self.streamedID) ?? "r-\(entry.id)"
                rows.append(TranscriptRow(id: id, content: .reply(text), entry: entry.id))
            }
            return rows
        case .tool(let tool):
            return [Self.row(of: tool, entry: entry.id)].compactMap(\.self)
        case .compaction, .notice, .unknown:
            return []
        }
    }

    /// The streaming message and the calls running now, less the calls whose entries have arrived. A message whose
    /// entry has arrived is drawn from the entry too: the live layer that drops it comes just after.
    func rows(of live: LiveState, committed: Set<ToolCallID>, sandboxIsStarting: Bool) -> [TranscriptRow] {
        var rows: [TranscriptRow] = []
        if let message = live.message, !streamed.values.contains(message.createdAt) {
            let id = Self.streamedID(message.createdAt)
            if let text = message.content.text {
                rows.append(TranscriptRow(id: id, content: .reply(text), entry: nil))
            } else if let thought = message.content.latestReasoning {
                rows.append(TranscriptRow(id: id, content: .thought(.init(text: thought, isLive: true)), entry: nil))
            }
        }
        return rows
            + live.tools.filter { !committed.contains($0.id) }
            .compactMap { Self.row(of: $0, entry: nil, sandboxIsStarting: sandboxIsStarting) }
    }

    /// The person's message, the server's on their behalf drawn as question and answer, or another agent's. A steer's
    /// entry takes the row its bubble had while it waited.
    private func row(of message: Entry.Message, in entry: Entry) -> TranscriptRow {
        let text = message.content.text ?? ""
        let content = TranscriptRow.Content.user(text: text, images: message.content.images)
        guard let sent = entry.sent else {
            let sender = message.from ?? .person
            if let note = AgentNote(from: sender, text: text, date: entry.createdAt) {
                return TranscriptRow(id: "u-\(entry.id)", content: .note(note), entry: entry.id)
            }
            return TranscriptRow(
                id: "u-\(entry.id)", content: QuestionAnswers.pairs(of: sender).map { .answers($0) } ?? content,
                entry: entry.id)
        }
        return TranscriptRow(
            id: sent.steered ? TranscriptSteer.rowID(of: sent.operationId) : "u-\(entry.id)", content: content,
            entry: entry.id, steer: sent.steered ? .read : nil)
    }

    /// A call, under its tool call ID so its row stays the same row when the live layer's call gets its entry.
    private static func row(
        of tool: ToolActivity, entry: EntryID?, sandboxIsStarting: Bool = false
    ) -> TranscriptRow? {
        guard let summary = ToolSummary(tool, sandboxIsStarting: sandboxIsStarting) else { return nil }
        let content: TranscriptRow.Content =
            switch tool.outcome {
            case .uncertain:
                .uncertain(command: tool.name == "bash" ? summary.target ?? summary.verb : summary.text)
            case .succeeded, .failed, .interrupted, .unavailable, .pending, .running, .unknown:
                .tool(.init(summary: summary, opens: entry ?? ToolDetail.liveID(tool.id), isLive: !tool.isSettled))
            }
        return TranscriptRow(id: "x-\(tool.id)", content: content, entry: entry)
    }
}

nonisolated extension Entry {
    var message: Message? {
        if case .message(let message) = body { message } else { nil }
    }

    /// How a message the person sent reached the agent. Nil for any other.
    var sent: Message.Sent? { message?.from == .person ? message?.sent : nil }

    var isFromUser: Bool { message?.role.known == .user }

    /// A user-role message the server wrote for the person: a question's answer, a secret request's outcome, or
    /// what another agent sent. It belongs to the turn that asked, but starts a new run of the agent there.
    var isServerWritten: Bool { isFromUser && sent == nil }

    /// A message the person sent that isn't a steer into the turn going.
    var startsTurn: Bool { sent?.steered == false }

    var isSummary: Bool {
        body == .compaction
    }

    /// The person's message, or the agent's words: work before it stays as it is, whatever comes after.
    var endsWork: Bool { isFromUser || message?.content.text != nil }
}

nonisolated extension [ContentBlock] {
    /// The text blocks joined, or nil when there are none with text.
    var text: String? {
        let parts = compactMap { if case .text(let text) = $0, !text.isEmpty { text } else { nil } }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    var images: [ImageRef] {
        compactMap { if case .image(let image) = $0 { image } else { nil } }
    }

    private var thoughts: [String] {
        compactMap { if case .reasoning(let text) = $0 { text } else { nil } }
    }

    /// The reasoning blocks joined, empty when every one is (redacted thinking); nil when there are none.
    fileprivate var reasoning: String? {
        thoughts.isEmpty ? nil : thoughts.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// The newest reasoning block with words in it, the one the model is writing now; empty when it is redacted.
    fileprivate var latestReasoning: String? {
        thoughts.last { !$0.isEmpty } ?? thoughts.last
    }
}

nonisolated fileprivate extension ToolActivity {
    var isSettled: Bool {
        switch outcome {
        case .succeeded, .failed, .interrupted, .unavailable: true
        case .pending, .running, .uncertain, .unknown: false
        }
    }
}

nonisolated fileprivate extension TranscriptRow {
    var isCall: Bool {
        if case .tool = content { true } else { false }
    }
}

/// How long a turn's work took, for "Worked for 2m 14s" and the running turn's "Working for 12s". Only the work
/// counts: the agent often stops to wait for a question's answer or a secret, and the server starts a new run when it
/// comes, so the person's wait sits between two runs and is left out.
nonisolated enum TranscriptTiming {
    /// A run's seconds: from its first message or tool to its last.
    static func seconds(of run: some Collection<Entry>) -> Int {
        guard let times = span(run) else { return 0 }
        return Int(times.upperBound.timeIntervalSince(times.lowerBound).rounded())
    }

    /// Where the running turn's clock counts from: its newest run's start, moved back by the seconds its earlier runs
    /// worked, so the clock goes on from where they left off without the wait between them.
    static func clockStart(of turn: some RandomAccessCollection<Entry>) -> Date? {
        let runs = turn.cut(before: \.isServerWritten)
        let earlier = runs.dropLast().reduce(0) { $0 + seconds(of: $1) }
        return runs.last?.first?.createdAt.addingTimeInterval(-TimeInterval(earlier))
    }

    /// When some work began and ended. Only messages and calls count: the server writes a notice after an edit
    /// with a time older than the turn it sits in, which made a finished turn read "Worked for 0s".
    static func span(_ entries: some Collection<Entry>) -> ClosedRange<Date>? {
        let times = entries.compactMap { entry -> Date? in
            switch entry.body {
            case .message, .tool: entry.createdAt
            case .compaction, .notice, .unknown: nil
            }
        }
        guard let start = times.min(), let end = times.max() else { return nil }
        return start...end
    }
}

nonisolated extension RandomAccessCollection {
    /// The collection in parts, each but the first starting at an element that `starts` one.
    func cut(before starts: (Element) -> Bool) -> [SubSequence] {
        guard !isEmpty else { return [] }
        let cuts = [startIndex] + indices.dropFirst().filter { starts(self[$0]) } + [endIndex]
        return zip(cuts, cuts.dropFirst()).map { self[$0..<$1] }
    }
}

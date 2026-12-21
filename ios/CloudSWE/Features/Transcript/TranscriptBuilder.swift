import Foundation

/// Appends a chat's rows in order for `TranscriptLayout`, turn by turn.
///
/// A turn is read as items: the person's messages, the agent's words, its thoughts and its tool calls. Thoughts and
/// calls in a row are work; anything else (words, an answer, a call whose outcome is unknown) ends the run of work.
/// A run with two calls or more is one line, "Read 3 files and ran 2 commands", that opens in place to its thoughts
/// and calls. A run with one call shows its thoughts and that call as they are.
nonisolated struct TranscriptBuilder {
    /// One thing a turn holds, before it becomes rows.
    enum Item {
        /// The person's message, or the server's on their behalf (a question's answer, a secret's outcome).
        case message(Entry, String)
        /// The agent's words: an answer, or what it wrote between calls.
        case text(id: String, entry: EntryID?, String)
        case thought(id: String, entry: EntryID?, String, isLive: Bool)
        case call(id: String, entry: EntryID?, ToolActivity, ToolSummary, isLive: Bool)
        case uncertain(id: String, entry: EntryID?, command: String)
        /// The line a finished run's work folds under.
        case fold(id: String, entry: EntryID?, TranscriptRow.Fold)
    }

    let questions: [Question]
    /// The rows the person opened in place.
    private let expanded: Set<String>
    /// The agent's messages the app watched stream (`ConversationState.streamed`).
    private let streamed: [EntryID: Date]
    var rows: [TranscriptRow] = []
    /// Every row ID this build asked `expanded` about, in order. Rows built from the same entries stay right for
    /// as long as each of these is still open, or still closed (`TranscriptRows`).
    private(set) var asked: [String] = []

    init(questions: [Question], expanded: Set<String>, streamed: [EntryID: Date] = [:]) {
        self.questions = questions
        self.expanded = expanded
        self.streamed = streamed
    }

    /// The row of a message's words while it streams, and after it commits when the app watched it stream: one row,
    /// so the transcript keeps it where it was. Under a new ID the scroll view dropped the row it had drawn and
    /// measured, and with a long answer the only one on screen, for an estimate; the transcript then went blank (ANM-63).
    static func streamedID(_ start: Date) -> String {
        "live-\(Int64((start.timeIntervalSince1970 * 1000).rounded()))"
    }

    private mutating func isOpen(_ id: String) -> Bool {
        asked.append(id)
        return expanded.contains(id)
    }

    mutating func append(
        _ content: TranscriptRow.Content, id: String, entry: EntryID?, steer: TranscriptRow.Steer? = nil
    ) {
        rows.append(TranscriptRow(id: id, content: content, entry: entry, steer: steer))
    }

    /// A steer the model hasn't read yet, or whose entry hasn't arrived: the person's bubble with its badge.
    mutating func waiting(_ steer: TranscriptSteer, badge: TranscriptRow.Steer) {
        // The type only matters to the server; the bubble fetches an image by its ID.
        let images = steer.images.map { ImageRef(attachmentId: $0, mediaType: .unknown("image")) }
        append(.user(text: steer.text, images: images), id: steer.rowID, entry: nil, steer: badge)
    }

    // MARK: Turns

    /// A finished turn: the person's messages, the answers, and each run's last words, with the rest of each run's
    /// work folded under "Worked for 2m 14s" where it began. A message steered into a run stays out of the fold and
    /// splits it: the work after it folds under "Continued for …". A folded line the person opened shows its work in
    /// place, grouped as it was while it ran.
    ///
    /// - Parameter stopped: the person stopped this turn's last run.
    mutating func folded(_ turn: [Entry], stopped: Bool) {
        let runs = TranscriptTiming.runs(of: turn)
        var items: [Item] = []
        for (index, run) in runs.enumerated() { items += fold(run, stopped: stopped && index == runs.count - 1) }
        emit(items)
    }

    private mutating func fold(_ run: [Entry], stopped: Bool) -> [Item] {
        var segments: [[Entry]] = []
        for entry in run {
            if segments.isEmpty || entry.sent?.steered == true { segments.append([entry]) } else {
                segments[segments.count - 1].append(entry)
            }
        }
        let segmentItems = segments.map { Self.items($0, streamed: streamed) }
        // The run's last words stay out: the answer, or why it stopped to ask.
        let terminal = segmentItems.joined().last { if case .text = $0 { true } else { false } }?.id
        var items: [Item] = []
        for (index, segment) in segments.enumerated() {
            let work = segmentItems[index]
            let hides = { (item: Item) in item.isWork && item.id != terminal }
            guard let first = segment.first, let anchor = work.firstIndex(where: hides) else {
                items += work
                continue
            }
            let id = "fold-\(first.id.rawValue)"
            let kind: TranscriptRow.Fold.Kind
            if index > 0 {
                let end = TranscriptTiming.span(segment)?.upperBound ?? first.createdAt
                kind = .continued(seconds: max(0, Int(end.timeIntervalSince(first.createdAt).rounded())))
            } else {
                let seconds = TranscriptTiming.seconds(of: run)
                kind = stopped ? .stopped(seconds: seconds) : .worked(seconds: seconds)
            }
            let isExpanded = isOpen(id)
            items += work[..<anchor]
            items.append(.fold(id: id, entry: first.id, .init(kind: kind, isExpanded: isExpanded)))
            items += work[anchor...].filter { isExpanded || !hides($0) }
        }
        return items
    }

    /// A turn still going: every message, answer, thought and call in order, then the live layer's, with "Working for
    /// 12s" ticking where its work starts. The line has the ID the turn's first fold gets when it finishes, so it stays
    /// one row.
    ///
    /// - Parameters:
    ///   - items: the turn's items, or a part of them: `TranscriptRows` builds a long turn in two parts.
    ///   - clock: the turn's first entry and where the clock counts from; nil leaves the line out.
    mutating func expanded(_ items: [Item], clock: (first: EntryID, since: Date)?) {
        var items = items
        if let clock {
            let start = items.firstIndex { !$0.isMessage } ?? items.endIndex
            let fold = TranscriptRow.Fold(kind: .working(since: clock.since))
            items.insert(.fold(id: "fold-\(clock.first.rawValue)", entry: clock.first, fold), at: start)
        }
        emit(items)
    }

    // MARK: Items

    /// True when the entry ends the work before it, whatever comes after: the person's message, or the agent's
    /// words. The rows up to such an entry don't change when entries land after it. A call whose outcome is unknown
    /// ends work too, but only when its tool can be drawn, so it isn't counted here.
    static func endsWork(_ entry: Entry) -> Bool {
        guard case .message(let message) = entry.body else { return false }
        return message.role.known == .user || message.content.text != nil
    }

    static func items(_ turn: some Sequence<Entry>, streamed: [EntryID: Date]) -> [Item] {
        turn.flatMap { entry -> [Item] in
            switch entry.body {
            case .message(let message) where message.role.known == .user:
                return [.message(entry, entry.personText ?? "")]
            case .message(let message):
                var items: [Item] = []
                if let reasoning = message.content.reasoning {
                    items.append(.thought(id: "t-\(entry.id.rawValue)", entry: entry.id, reasoning, isLive: false))
                }
                if let text = message.content.text {
                    let id = streamed[entry.id].map(streamedID) ?? "r-\(entry.id.rawValue)"
                    items.append(.text(id: id, entry: entry.id, text))
                }
                return items
            case .tool(let tool):
                return call(tool, entry: entry.id).map { [$0] } ?? []
            case .native, .unknown:
                return []
            }
        }
    }

    /// The streaming message and the calls running now, after the committed entries. A message whose entry has
    /// arrived is drawn from the entry: the live layer that drops it comes just after.
    static func items(_ live: LiveState, committed: Set<ToolCallID>, streamed: [EntryID: Date]) -> [Item] {
        var items: [Item] = []
        if let message = live.message, !streamed.values.contains(message.createdAt) {
            let id = streamedID(message.createdAt)
            if let text = message.content.text {
                items.append(.text(id: id, entry: nil, text))
            } else if let thought = message.content.latestReasoning {
                items.append(.thought(id: id, entry: nil, thought, isLive: true))
            }
        }
        for tool in live.tools where !committed.contains(tool.id) {
            if let item = call(tool, entry: nil) { items.append(item) }
        }
        return items
    }

    /// A call, under its tool call ID so its row stays the same row when the live layer's call gets its entry.
    private static func call(_ tool: ToolActivity, entry: EntryID?) -> Item? {
        guard let summary = ToolSummary(tool) else { return nil }
        let id = "x-\(tool.id.rawValue)"
        if case .uncertain = tool.outcome { return .uncertain(id: id, entry: entry, command: summary.runningText) }
        return .call(id: id, entry: entry, tool, summary, isLive: !tool.isSettled)
    }

    // MARK: Rows

    /// Rows for items in order: work in a row is gathered, and anything else ends it.
    mutating func emit(_ items: [Item]) {
        var work: [Item] = []
        for item in items {
            switch item {
            case .thought, .call:
                work.append(item)
            case .message(let entry, let text):
                flush(&work)
                message(entry, text: text)
            case .text(let id, let entry, let text):
                flush(&work)
                append(.reply(text), id: id, entry: entry)
            case .uncertain(let id, let entry, let command):
                flush(&work)
                append(.uncertain(command: command), id: id, entry: entry)
            case .fold(let id, let entry, let fold):
                flush(&work)
                append(.fold(fold), id: id, entry: entry)
            }
        }
        flush(&work)
    }

    /// One run of work: a group line when it made two calls or more, open in place when the person opened it.
    private mutating func flush(_ work: inout [Item]) {
        defer { work = [] }
        let calls = work.compactMap { item -> (id: String, entry: EntryID?, tool: ToolActivity)? in
            if case .call(let id, let entry, let tool, _, _) = item { (id, entry, tool) } else { nil }
        }
        guard calls.count > 1, let first = calls.first else {
            for item in work { single(item) }
            return
        }
        let id = "g-\(first.id.dropFirst("x-".count))"
        let isExpanded = isOpen(id)
        let failed = calls.last.map { if case .failed = $0.tool.outcome { true } else { false } } ?? false
        let activity = Self.activity(work)
        let group = TranscriptRow.ToolGroup(
            summary: ToolGroupSummary.sentence(calls.map(\.tool)), count: calls.count,
            entries: calls.compactMap(\.entry), activity: activity?.words, thought: activity?.thought,
            failed: failed, isExpanded: isExpanded)
        append(.group(group), id: id, entry: first.entry)
        if isExpanded {
            for item in work { single(item) }
        }
    }

    /// What a run of work is doing now: its newest live item, a call running or a thought being written.
    private static func activity(_ work: [Item]) -> (words: String, thought: String?)? {
        for item in work.reversed() {
            switch item {
            case .thought(_, _, let text, isLive: true):
                return ("Thinking", ThoughtLine.of(text).nilIfEmpty)
            case .call(_, _, _, let summary, isLive: true):
                return (summary.activeText, nil)
            default:
                continue
            }
        }
        return nil
    }

    private mutating func single(_ item: Item) {
        switch item {
        case .thought(let id, let entry, let text, let isLive):
            let thought = TranscriptRow.Thought(text: text, isLive: isLive, isExpanded: isOpen(id))
            append(.thought(thought), id: id, entry: entry)
        case .call(let id, let entry, let tool, let summary, let isLive):
            let call = TranscriptRow.Call(summary: summary, opens: entry ?? ToolDetail.liveID(tool.id), isLive: isLive)
            append(.tool(call), id: id, entry: entry)
        case .message, .text, .uncertain, .fold:
            break
        }
    }

    // MARK: Messages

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

    /// A message of the person's, or the server's answer on their behalf drawn as question and answer.
    private mutating func message(_ entry: Entry, text: String) {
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
}

nonisolated extension TranscriptBuilder.Item {
    var id: String? {
        switch self {
        case .message(let entry, _): "u-\(entry.id.rawValue)"
        case .text(let id, _, _), .thought(let id, _, _, _), .call(let id, _, _, _, _), .uncertain(let id, _, _),
            .fold(let id, _, _):
            id
        }
    }

    var isMessage: Bool {
        if case .message = self { true } else { false }
    }

    /// Folds into a finished run's line: its thoughts, calls and words.
    var isWork: Bool {
        switch self {
        case .text, .thought, .call: true
        case .message, .uncertain, .fold: false
        }
    }
}

nonisolated extension Entry {
    var toolActivity: ToolActivity? {
        if case .tool(let tool) = body { tool } else { nil }
    }

    /// How a message the person sent reached the agent, as the server marked it.
    var sent: Entry.Message.Sent? {
        if case .message(let message) = body { message.sent } else { nil }
    }

    /// The text of a message the person (or the server, for an answer) sent.
    var personText: String? {
        guard case .message(let message) = body, message.role.known == .user else { return nil }
        return message.content.text ?? ""
    }

    /// The text of an assistant message, when it has any.
    var agentText: String? {
        guard case .message(let message) = body, message.role.known == .assistant else { return nil }
        return message.content.text
    }

    fileprivate var images: [ImageRef] {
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
    /// Finished one way or another: no longer "Running".
    var isSettled: Bool {
        switch outcome {
        case .succeeded, .failed, .interrupted, .unavailable: true
        case .pending, .running, .uncertain, .unknown: false
        }
    }
}

nonisolated fileprivate extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

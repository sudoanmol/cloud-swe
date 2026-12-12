import Foundation

/// The work log's rows: one row per step, or per group of parallel steps of the same kind, in the order they happened.
/// Built from the transcript's tool entries and the live layer, so the screen holds no logic of its own.
nonisolated enum WorkLogLayout {
    /// Calls started this close together are shown as one parallel step ("Ran 3 commands in parallel").
    static let parallelWindow: TimeInterval = 6

    struct Log: Hashable, Sendable {
        let steps: [Step]
        let summary: Summary
    }

    struct Summary: Hashable, Sendable {
        let seconds: Int
        let steps: Int
        let groups: Int
        let isWorking: Bool

        /// "Worked for 6m 12s · 14 steps", or "Working for …" while the run goes.
        var text: String {
            let word = isWorking ? "Working" : "Worked"
            let steps = steps == 1 ? "1 step" : "\(steps) steps"
            return "\(word) for \(TranscriptFormat.duration(seconds)) · \(steps)"
        }
    }

    struct Step: Identifiable, Hashable, Sendable {
        enum Icon: Hashable, Sendable {
            case thought, file, terminal, edit, search, folder, web, script, git, environment, other
        }

        /// The row's leading circle and outcome colour.
        enum Tone: Hashable, Sendable {
            case neutral
            case working
            case failed
            /// Needs attention: an outcome that can't be read yet, or one that never will be.
            case attention
            case success
        }

        /// The line under a command, or the outcome of any step that did not simply succeed.
        struct Outcome: Hashable, Sendable {
            let word: String
            let tone: Tone
            /// What follows the word: an exit code, a duration or the server's reason.
            let rest: String?
        }

        enum Detail: Hashable, Sendable {
            /// File names, commands, a pattern or a repository: drawn in the code font.
            case code(String)
            /// A thought's first line: drawn as secondary prose.
            case prose(String)
            /// "Scoreboard.tsx +3 more", then the added and removed counts.
            case diff(String, added: Int, removed: Int)
        }

        let id: String
        let icon: Icon
        let tone: Tone
        let title: String
        /// The title is a command or a path: drawn in the code font.
        let isCodeTitle: Bool
        let detail: Detail?
        let outcome: Outcome?
        /// The entries this step stands for, oldest first. Empty for a live call, which has no entry yet.
        let entries: [EntryID]
        /// The entry whose detail this row opens: every step that stands for one tool call has one. A live call's is
        /// `ToolDetail.liveID(_:)`.
        let opens: EntryID?
        /// Where an external row goes: a pull request.
        let link: URL?
        let duration: Int?
        /// The call is still going: the leading circle turns a spinner.
        let isWorking: Bool

        /// How many steps this row stands for in the summary: a group counts each call, and a thought is no step.
        var count: Int { icon == .thought ? 0 : max(1, entries.count) }
    }

    /// The steps of "Worked for 6m 12s · 13 steps": the tool calls the work log shows, thoughts not counted. The
    /// work log's header and the chat's line both say this number, so both read it from here.
    static func stepCount(_ entries: [Entry]) -> Int {
        entries.count { entry in
            if case .tool(let tool) = entry.body { ToolSummary(tool) != nil } else { false }
        }
    }

    /// - Parameter turn: the first entry of the one turn to show, as `TranscriptLayout.turns` splits them. Nil, or an
    ///   ID no turn starts with any more (an edit rewound the chat while the sheet was open), shows the whole chat.
    static func log(
        entries: [Entry], live: LiveState, session: Session?, now: Date,
        liveStarts: [ToolCallID: Date] = [:], turn: EntryID? = nil
    ) -> Log {
        let turns = TranscriptLayout.turns(entries)
        let chosen = turn.flatMap { id in turns.first { $0.first?.id == id } }
        // The live layer and "Working for" belong to the newest turn, so an older turn's log leaves them out.
        let showsLive = chosen == nil || chosen?.first?.id == turns.last?.first?.id
        let working = showsLive && isWorking(session: session, live: live)

        let scoped = chosen ?? entries
        let starts = callStarts(scoped)
        var steps = grouped(items(entries: scoped, starts: starts, now: now))
        if showsLive {
            if let message = live.message, isThinking(message.content) {
                steps.append(thinkingStep())
            }
            let committed = Set(entries.compactMap(toolActivity))
            for tool in live.tools where !committed.contains(tool.toolCallId) {
                if let step = liveStep(tool, starts: liveStarts, now: now) { steps.append(step) }
            }
        }
        let seconds =
            chosen.map { seconds($0, working: working, now: now) }
            ?? turns.enumerated().reduce(0) { total, item in
                total + seconds(item.element, working: working && item.offset == turns.count - 1, now: now)
            }
        return Log(
            steps: steps,
            summary: Summary(
                seconds: seconds, steps: steps.reduce(0) { $0 + $1.count }, groups: steps.count, isWorking: working))
    }

    /// A run is going, or the live layer holds something: the header says "Working for".
    static func isWorking(session: Session?, live: LiveState) -> Bool {
        TranscriptLayout.isActive(session: session, live: live)
    }

    // MARK: Steps

    private enum Item {
        case thought(Step)
        case tool(ToolDraft)
    }

    private enum GroupKind: Hashable {
        case read, command, edit
    }

    private struct PullRequest {
        let url: URL
        let number: String
        let display: String
    }

    private struct ToolDraft {
        let entry: Entry
        let tool: ToolActivity
        let icon: Step.Icon
        let summary: ToolSummary
        let group: GroupKind?
        let path: String?
        let command: String?
        let start: Date
        let duration: Int?
        let pullRequest: PullRequest?

        var isCommand: Bool { tool.name == "bash" }
    }

    private static func items(entries: [Entry], starts: [ToolCallID: Date], now: Date) -> [Item] {
        var items: [Item] = []
        var previous: Entry?

        for entry in entries {
            switch entry.body {
            case .message(let message):
                if let reasoning = reasoning(message.content) {
                    items.append(.thought(thoughtStep(entry, reasoning: reasoning, after: previous)))
                }
            case .tool(let tool):
                if let draft = draft(entry, tool, starts: starts, now: now) { items.append(.tool(draft)) }
            case .native, .unknown:
                break
            }
            previous = entry
        }
        return items
    }

    private static func grouped(_ items: [Item]) -> [Step] {
        var steps: [Step] = []
        var group: [ToolDraft] = []
        var grouping: GroupKind?

        func flush() {
            guard let first = group.first else { return }
            steps.append(groupStep(group, first: first))
            group = []
            grouping = nil
        }

        for item in items {
            switch item {
            case .thought(let step):
                flush()
                steps.append(step)
            case .tool(let draft):
                if let pull = draft.pullRequest {
                    flush()
                    steps.append(pullRequestStep(draft, pull))
                    continue
                }
                if draft.group != nil, draft.group == grouping, let start = group.first?.start,
                    draft.start.timeIntervalSince(start) <= parallelWindow
                {
                    group.append(draft)
                } else {
                    flush()
                    if draft.group != nil {
                        group = [draft]
                        grouping = draft.group
                    } else {
                        steps.append(singleStep(draft))
                    }
                }
            }
        }
        flush()
        return steps
    }

    // MARK: Drafts

    private static func draft(
        _ entry: Entry, _ tool: ToolActivity, starts: [ToolCallID: Date], now: Date
    ) -> ToolDraft? {
        guard let summary = ToolSummary(tool) else { return nil }
        let start = starts[tool.id] ?? entry.createdAt
        let end: Date
        if case .running = tool.outcome { end = max(now, start) } else { end = entry.createdAt }
        let seconds = Int(end.timeIntervalSince(start).rounded())
        return ToolDraft(
            entry: entry, tool: tool, icon: icon(tool.name, summary.icon), summary: summary,
            group: groupKind(tool), path: tool.workLogString("path"), command: tool.workLogCommand,
            start: start, duration: seconds >= 1 ? seconds : nil,
            pullRequest: tool.name == "bash" ? pullRequest(tool.workLogOutput) : nil)
    }

    private static func icon(_ name: String, _ icon: ToolSummary.Icon) -> Step.Icon {
        switch name {
        case "bash_background", "bash_output", "bash_stop": .terminal
        case "ls": .folder
        case "git", "git_clone", "git_set_base_repo": .git
        default:
            switch icon {
            case .file: .file
            case .terminal: .terminal
            case .edit: .edit
            case .search: .search
            case .folder: .folder
            case .web: .web
            case .script: .script
            case .git: .git
            case .environment: .environment
            case .other: .other
            }
        }
    }

    /// The kinds the board groups when one model answer starts several at once. Only a call that succeeded joins one.
    private static func groupKind(_ tool: ToolActivity) -> GroupKind? {
        guard case .succeeded = tool.outcome else { return nil }
        switch tool.name {
        case "read": return .read
        case "edit": return .edit
        case "bash": return pullRequest(tool.workLogOutput) == nil ? .command : nil
        default: return nil
        }
    }

    // MARK: Single steps

    private static func thoughtStep(_ entry: Entry, reasoning: String, after previous: Entry?) -> Step {
        let seconds = previous.map { Int(entry.createdAt.timeIntervalSince($0.createdAt).rounded()) }
        let positive = (seconds ?? 0) > 0 ? seconds : nil
        let preview = reasoning.workLogFirstLine
        return Step(
            id: "t-\(entry.id.rawValue)", icon: .thought, tone: .neutral,
            title: positive.map { "Thought for \($0)s" } ?? "Thought", isCodeTitle: false,
            detail: preview.isEmpty ? nil : .prose(preview), outcome: nil, entries: [entry.id], opens: nil, link: nil,
            duration: positive, isWorking: false)
    }

    private static func thinkingStep() -> Step {
        Step(
            id: "live-thinking", icon: .thought, tone: .working, title: "Thinking…", isCodeTitle: false, detail: nil,
            outcome: nil, entries: [], opens: nil, link: nil, duration: nil, isWorking: true)
    }

    private static func singleStep(_ draft: ToolDraft) -> Step {
        let detail: Step.Detail?
        switch draft.group {
        case .read:
            detail = draft.path.map { .code($0) }
        case .edit:
            detail = editDetail([draft])
        case .command:
            detail = nil
        case nil:
            detail = singleDetail(draft)
        }
        return Step(
            id: "x-\(draft.entry.id.rawValue)", icon: draft.icon, tone: tone(draft), title: title(draft),
            isCodeTitle: draft.isCommand, detail: detail, outcome: outcome(draft),
            entries: [draft.entry.id], opens: draft.entry.id, link: nil, duration: draft.duration,
            isWorking: isWorking(draft.tool.outcome))
    }

    private static func title(_ draft: ToolDraft) -> String {
        switch draft.tool.name {
        case "read": return "Read 1 file"
        case "edit": return "Edited 1 file"
        case "write": return "Wrote 1 file"
        case "bash": return draft.summary.target ?? draft.summary.runningText
        case "git_clone": return "Cloned a repository"
        case "git_set_base_repo": return "Changed the base repository"
        default: return draft.summary.verb
        }
    }

    private static func singleDetail(_ draft: ToolDraft) -> Step.Detail? {
        switch draft.tool.name {
        case "bash":
            return nil
        case "read", "write":
            return draft.path.map { .code($0) }
        case "git_clone", "git_set_base_repo":
            return draft.tool.workLogString("url").map { .code($0) }
        case "codemode":
            return nestedDetail(draft.tool.nestedCalls)
        default:
            return draft.summary.target.map { draft.summary.isTargetCode ? .code($0) : .prose($0) }
        }
    }

    private static func nestedDetail(_ calls: [NestedCallSummary]) -> Step.Detail? {
        guard let first = calls.first else { return nil }
        let preview = [first.name, first.argumentsPreview].filter { !$0.isEmpty }.joined(separator: " ")
        let more = calls.count > 1 ? " +\(calls.count - 1) more" : ""
        return .code(preview + more)
    }

    // MARK: Groups

    private static func groupStep(_ group: [ToolDraft], first: ToolDraft) -> Step {
        let count = group.count
        let kind = first.group
        let title: String
        let detail: Step.Detail?
        switch kind {
        case .read:
            title = count == 1 ? "Read 1 file" : "Read \(count) files"
            let paths = group.compactMap(\.path)
            detail = paths.isEmpty ? nil : .code(paths.joined(separator: ", "))
        case .command:
            title = count == 1 ? (first.summary.target ?? first.summary.runningText) : "Ran \(count) commands in parallel"
            let commands = group.compactMap(\.command)
            detail = count == 1 || commands.isEmpty ? nil : .code(commands.joined(separator: " · "))
        case .edit:
            title = count == 1 ? "Edited 1 file" : "Edited \(count) files"
            detail = editDetail(group)
        case nil:
            title = first.summary.verb
            detail = nil
        }
        return Step(
            id: "g-\(first.entry.id.rawValue)", icon: first.icon, tone: .neutral, title: title,
            isCodeTitle: kind == .command && count == 1, detail: detail,
            outcome: count == 1 ? outcome(first) : nil, entries: group.map(\.entry.id),
            opens: count == 1 ? first.entry.id : nil, link: nil,
            duration: group.compactMap(\.duration).max(),
            isWorking: group.contains { isWorking($0.tool.outcome) })
    }

    private static func pullRequestStep(_ draft: ToolDraft, _ pull: PullRequest) -> Step {
        Step(
            id: "pr-\(draft.entry.id.rawValue)", icon: .git, tone: .success,
            title: "Opened pull request #\(pull.number)", isCodeTitle: false, detail: .code(pull.display),
            outcome: nil, entries: [draft.entry.id], opens: nil, link: pull.url, duration: draft.duration,
            isWorking: false)
    }

    private static func editDetail(_ group: [ToolDraft]) -> Step.Detail? {
        guard !group.isEmpty else { return nil }
        let first = group.first?.path ?? "a file"
        let more = group.count - 1
        let prefix = more > 0 ? "\(first) +\(more) more" : first
        let counts = group.compactMap { $0.tool.workLogPatchCounts }
        guard !counts.isEmpty else { return .code(prefix) }
        return .diff(
            prefix, added: counts.reduce(0) { $0 + $1.added }, removed: counts.reduce(0) { $0 + $1.removed })
    }

    // MARK: Outcomes

    private static func outcome(_ draft: ToolDraft) -> Step.Outcome? {
        let duration = draft.duration.map { TranscriptFormat.duration($0) }
        switch draft.tool.outcome {
        case .succeeded:
            guard draft.isCommand else { return nil }
            return .init(word: "Passed", tone: .success, rest: duration)
        case .failed(let failure):
            return .init(word: "Failed", tone: .failed, rest: exitCode(draft.tool).map { "exit \($0)" } ?? failure.message)
        case .interrupted(let interrupted):
            return .init(word: "Stopped", tone: .attention, rest: interrupted.reason)
        case .uncertain(let uncertain):
            return .init(word: "Outcome unknown", tone: .attention, rest: uncertain.reason)
        case .unavailable(let reason):
            return .init(word: "Unavailable", tone: .attention, rest: reason)
        case .pending:
            return .init(word: "Waiting", tone: .working, rest: nil)
        case .running:
            return .init(word: "Running", tone: .working, rest: duration)
        case .unknown:
            return .init(word: "Unknown", tone: .attention, rest: nil)
        }
    }

    private static func tone(_ draft: ToolDraft) -> Step.Tone {
        switch draft.tool.outcome {
        case .succeeded: .neutral
        case .failed: .failed
        case .pending, .running: .working
        case .interrupted, .uncertain, .unavailable, .unknown: .attention
        }
    }

    private static func isWorking(_ outcome: ToolOutcome) -> Bool {
        switch outcome {
        case .running, .pending: true
        default: false
        }
    }

    // MARK: Live

    private static func liveStep(_ tool: ToolActivity, starts: [ToolCallID: Date], now: Date) -> Step? {
        guard let summary = ToolSummary(tool) else { return nil }
        let start = starts[tool.id]
        let duration = start.map { max(0, Int(now.timeIntervalSince($0).rounded())) }
        let shown = duration.flatMap { $0 >= 1 ? TranscriptFormat.duration($0) : nil }
        let draft = ToolDraft(
            entry: Entry(id: ToolDetail.liveID(tool.id), createdAt: start ?? now, body: .tool(tool)),
            tool: tool, icon: icon(tool.name, summary.icon), summary: summary, group: groupKind(tool),
            path: tool.workLogString("path"), command: tool.workLogCommand, start: start ?? now,
            duration: duration.flatMap { $0 >= 1 ? $0 : nil }, pullRequest: nil)
        let detail: Step.Detail?
        switch tool.name {
        case "bash":
            detail = nil
        case "read", "write":
            detail = draft.path.map { .code($0) }
        case "codemode":
            detail = nestedDetail(tool.nestedCalls)
        default:
            detail = summary.target.map { summary.isTargetCode ? .code($0) : .prose($0) }
        }
        let running: Step.Outcome?
        switch tool.outcome {
        case .failed(let failure):
            running = .init(word: "Failed", tone: .failed, rest: failure.message)
        case .uncertain(let uncertain):
            running = .init(word: "Outcome unknown", tone: .attention, rest: uncertain.reason)
        case .unavailable(let reason):
            running = .init(word: "Unavailable", tone: .attention, rest: reason)
        case .pending:
            running = .init(word: "Waiting", tone: .working, rest: nil)
        default:
            running = .init(word: "Running", tone: .working, rest: shown)
        }
        return Step(
            id: "live-\(tool.id.rawValue)", icon: draft.icon, tone: tone(draft),
            title: tool.name == "bash" ? (summary.target ?? summary.runningText) : title(draft),
            isCodeTitle: tool.name == "bash", detail: detail, outcome: running, entries: [],
            opens: ToolDetail.liveID(tool.id), link: nil, duration: draft.duration,
            isWorking: isWorking(tool.outcome))
    }

    // MARK: Summary

    /// A turn's seconds: each of its runs from its first message or tool to its last, or to `now` for the run going
    /// now, added up. The chat's "Worked for …" line reads the same, so the two agree. The whole chat's header adds
    /// its turns' seconds, so neither the time between turns nor the wait for an answer inside one counts as work.
    static func seconds(of turn: [Entry]) -> Int {
        seconds(turn, working: false, now: .distantPast)
    }

    private static func seconds(_ turn: [Entry], working: Bool, now: Date) -> Int {
        let runs = runs(of: turn)
        return runs.indices.reduce(0) { total, index in
            total + runSeconds(runs[index], working: working && index == runs.count - 1, now: now)
        }
    }

    private static func runSeconds(_ run: [Entry], working: Bool, now: Date) -> Int {
        let times = span(run)
        let start = times?.lowerBound ?? now
        let end = working ? now : (times?.upperBound ?? now)
        return max(0, Int(end.timeIntervalSince(start).rounded()))
    }

    /// A turn cut at each question's answer and secret's outcome. The agent often stops to wait for one, and the
    /// server starts a new run when it comes, so the person's wait sits between two runs.
    static func runs(of turn: [Entry]) -> [[Entry]] {
        var runs: [[Entry]] = []
        for entry in turn {
            if runs.isEmpty || entry.isServerWritten { runs.append([entry]) } else { runs[runs.count - 1].append(entry) }
        }
        return runs
    }

    /// Where the running turn's "Working for …" clock counts from: its newest run's start, moved back by the seconds
    /// its earlier runs worked, so the clock goes on from where they left off without the wait between them.
    static func clockStart(of turn: [Entry]) -> Date? {
        let runs = runs(of: turn)
        guard let start = runs.last?.first?.createdAt else { return nil }
        let earlier = runs.dropLast().reduce(0) { $0 + runSeconds($1, working: false, now: .distantPast) }
        return start.addingTimeInterval(-TimeInterval(earlier))
    }

    /// When a turn's work began and ended: its oldest and newest message or tool entry. "Worked for …" on the chat's
    /// line and the work log's header both read it. Native records are left out: the server writes some (a notice
    /// after an edit) with a time older than the turn they sit in, which made a finished turn read "Worked for 0s".
    static func span(_ entries: [Entry]) -> ClosedRange<Date>? {
        let times = entries.compactMap { entry -> Date? in
            switch entry.body {
            case .message, .tool: entry.createdAt
            case .native, .unknown: nil
            }
        }
        guard let start = times.min(), let end = times.max() else { return nil }
        return start...end
    }

    // MARK: Helpers

    private static func callStarts(_ entries: [Entry]) -> [ToolCallID: Date] {
        var starts: [ToolCallID: Date] = [:]
        for entry in entries {
            guard case .message(let message) = entry.body else { continue }
            for block in message.content {
                if case .toolCall(let call) = block, starts[call.toolCallId] == nil {
                    starts[call.toolCallId] = entry.createdAt
                }
            }
        }
        return starts
    }

    private static func toolActivity(_ entry: Entry) -> ToolCallID? {
        if case .tool(let tool) = entry.body { tool.id } else { nil }
    }

    private static func reasoning(_ content: [ContentBlock]) -> String? {
        let parts = content.compactMap { block -> String? in
            if case .reasoning(let text) = block, !text.isEmpty { text } else { nil }
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    private static func isThinking(_ content: [ContentBlock]) -> Bool {
        let hasText = content.contains { if case .text = $0 { true } else { false } }
        return !hasText && content.contains { if case .reasoning = $0 { true } else { false } }
    }

    private static func exitCode(_ tool: ToolActivity) -> Int? {
        guard case .object(let fields) = tool.structuredOutput, case .number(let code) = fields["exitCode"] else {
            return nil
        }
        return Int(code)
    }

    private static func pullRequest(_ output: String?) -> PullRequest? {
        guard let output else { return nil }
        for token in output.split(whereSeparator: { $0.isWhitespace || ",)\"'".contains($0) }) {
            guard token.hasPrefix("https://github.com/"), let marker = token.range(of: "/pull/") else { continue }
            let number = token[marker.upperBound...].prefix { $0.isNumber }
            guard !number.isEmpty, let url = URL(string: String(token)) else { continue }
            let display = token.replacingOccurrences(of: "https://", with: "")
            return PullRequest(url: url, number: String(number), display: String(display))
        }
        return nil
    }
}

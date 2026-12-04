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
        /// The one command whose output this row opens.
        let output: EntryID?
        /// Where an external row goes, such as a pull request.
        let link: URL?
        /// A code-mode script's calls, shown when the row is opened.
        let nested: [NestedCallSummary]
        let duration: Int?
        /// The call is still going: the leading circle turns a spinner.
        let isWorking: Bool

        /// How many steps this row stands for in the summary: a group counts each call.
        var count: Int { max(1, entries.count) }
    }

    static func log(
        entries: [Entry], live: LiveState, session: Session?, now: Date,
        liveStarts: [ToolCallID: Date] = [:]
    ) -> Log {
        let starts = callStarts(entries)
        var steps = grouped(items(entries: entries, starts: starts, now: now))
        if let message = live.message, isThinking(message.content) {
            steps.append(thinkingStep())
        }
        let committed = Set(entries.compactMap(toolActivity))
        for tool in live.tools where !committed.contains(tool.toolCallId) {
            if let step = liveStep(tool, starts: liveStarts, now: now) { steps.append(step) }
        }
        let working = isWorking(session: session, live: live)
        return Log(steps: steps, summary: summary(steps: steps, entries: entries, working: working, now: now))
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
        let preview = reasoning.firstLine
        return Step(
            id: "t-\(entry.id.rawValue)", icon: .thought, tone: .neutral,
            title: positive.map { "Thought for \($0)s" } ?? "Thought", isCodeTitle: false,
            detail: preview.isEmpty ? nil : .prose(preview), outcome: nil, entries: [entry.id], output: nil, link: nil,
            nested: [], duration: positive, isWorking: false)
    }

    private static func thinkingStep() -> Step {
        Step(
            id: "live-thinking", icon: .thought, tone: .working, title: "Thinking…", isCodeTitle: false, detail: nil,
            outcome: nil, entries: [], output: nil, link: nil, nested: [], duration: nil, isWorking: true)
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
            entries: [draft.entry.id], output: draft.isCommand ? draft.entry.id : nil, link: link(draft),
            nested: draft.tool.nestedCalls, duration: draft.duration, isWorking: isWorking(draft.tool.outcome))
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
            return draft.summary.target.map { .code($0) }
        }
    }

    private static func nestedDetail(_ calls: [NestedCallSummary]) -> Step.Detail? {
        guard let first = calls.first else { return nil }
        let preview = [first.name, first.argumentsPreview].filter { !$0.isEmpty }.joined(separator: " ")
        let more = calls.count > 1 ? " +\(calls.count - 1) more" : ""
        return .code(preview + more)
    }

    private static func link(_ draft: ToolDraft) -> URL? {
        switch draft.tool.name {
        case "web_fetch":
            return draft.tool.workLogString("url").flatMap(URL.init(string:))
        case "git_clone":
            return draft.tool.workLogString("url").flatMap(URL.init(string:))
        default:
            return nil
        }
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
            output: kind == .command && count == 1 ? first.entry.id : nil, link: nil, nested: [],
            duration: group.compactMap(\.duration).max(),
            isWorking: group.contains { isWorking($0.tool.outcome) })
    }

    private static func pullRequestStep(_ draft: ToolDraft, _ pull: PullRequest) -> Step {
        Step(
            id: "pr-\(draft.entry.id.rawValue)", icon: .git, tone: .success,
            title: "Opened pull request #\(pull.number)", isCodeTitle: false, detail: .code(pull.display),
            outcome: nil, entries: [draft.entry.id], output: nil, link: pull.url, nested: [], duration: draft.duration,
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
            entry: Entry(id: EntryID("live-\(tool.id.rawValue)"), createdAt: start ?? now, body: .tool(tool)),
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
            detail = summary.target.map { .code($0) }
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
            isCodeTitle: tool.name == "bash", detail: detail, outcome: running, entries: [], output: nil, link: nil,
            nested: tool.nestedCalls, duration: draft.duration, isWorking: isWorking(tool.outcome))
    }

    // MARK: Summary

    private static func summary(steps: [Step], entries: [Entry], working: Bool, now: Date) -> Summary {
        let start = entries.first?.createdAt ?? now
        let end = working ? now : (entries.last?.createdAt ?? now)
        return Summary(
            seconds: max(0, Int(end.timeIntervalSince(start).rounded())),
            steps: steps.reduce(0) { $0 + $1.count }, groups: steps.count, isWorking: working)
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

// MARK: - Tool helpers

/// Where a tool's file path points in the workspace: a read or edit names a file relative to the repository, while the
/// Files routes take a workspace path.
nonisolated enum WorkLogPaths {
    static func workspace(_ path: String, in session: Session?) -> String? {
        guard !path.hasPrefix("/") else { return nil }
        let parts = path.split(separator: "/").filter { $0 != "." }
        guard !parts.isEmpty, !parts.contains("..") else { return nil }
        var clean = parts.joined(separator: "/")
        guard let repo = session?.repos.first(where: \.base) ?? session?.repos.first, !repo.path.isEmpty,
            clean != repo.path, !clean.hasPrefix(repo.path + "/")
        else { return clean }
        clean = "\(repo.path)/\(clean)"
        return clean
    }
}

nonisolated extension ToolActivity {
    /// An argument as a non-empty string.
    func workLogString(_ key: String) -> String? {
        if case .string(let value) = arguments?[key], !value.isEmpty { value } else { nil }
    }

    /// A shell command's first line.
    var workLogCommand: String? {
        workLogString("command")?.firstLine
    }

    /// The output an outcome carries, whichever case it is.
    var workLogOutput: String? {
        switch outcome {
        case .succeeded(let output), .running(let output): output
        case .failed(let failure): failure.output
        case .interrupted(let interrupted): interrupted.output
        case .uncertain(let uncertain): uncertain.output
        case .unavailable, .pending, .unknown: nil
        }
    }

    /// Lines added and removed in an edit, from the unified patch in its details.
    var workLogPatchCounts: (added: Int, removed: Int)? {
        guard case .object(let fields) = details, case .string(let patch) = fields["patch"] else { return nil }
        var added = 0
        var removed = 0
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("+++") || line.hasPrefix("---") { continue }
            if line.hasPrefix("+") { added += 1 } else if line.hasPrefix("-") { removed += 1 }
        }
        return (added, removed)
    }
}

nonisolated fileprivate extension String {
    /// Up to the first newline.
    var firstLine: String {
        String(prefix { !$0.isNewline })
    }
}

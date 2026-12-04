import Foundation

/// One step's detail, read from its tool entry alone: what the agent asked for, what came back, how it ended and how
/// long it took. Nothing here reads the sandbox, so a step opens at once, even when the sandbox is asleep or gone.
/// Pure, so it is tested without a screen.
nonisolated struct ToolDetail: Hashable, Sendable {
    /// How the call ended, the same words for every tool.
    enum Status: Hashable, Sendable {
        case succeeded(code: Int?)
        case failed(code: Int?, message: String)
        case running
        case interrupted(reason: String)
        case uncertain(reason: String)
        case unavailable(reason: String)
        case pending
        case unknown
    }

    /// Which view a tool gets, chosen by its name.
    enum Kind: Hashable, Sendable {
        case command, read, edit, write, search, webSearch, webFetch, script, git, environment, other

        init(tool name: String) {
            switch name {
            case "bash", "bash_background", "bash_output", "bash_stop": self = .command
            case "read": self = .read
            case "edit": self = .edit
            case "write": self = .write
            case "grep", "find", "ls": self = .search
            case "web_search": self = .webSearch
            case "web_fetch": self = .webFetch
            case "codemode": self = .script
            case "git", "git_clone", "git_set_base_repo": self = .git
            case "environment", "set_environment_variable", "request_network_secret": self = .environment
            default: self = .other
            }
        }
    }

    let toolName: String
    let kind: Kind
    let content: ToolDetailContent
    let status: Status
    /// Seconds from the call's message to its result, or to `now` while it still runs.
    let seconds: Double?
    let images: [ImageRef]
    let isRunning: Bool
    /// The text the tool sent back, whatever the view draws of it.
    private let output: String?

    /// Nil when the entry is gone, or is not a tool call. A live call's ID is `live-<tool call ID>`: it is read from
    /// the live layer, or from its committed entry once it has one.
    init?(entries: [Entry], live: LiveState = .idle, id: EntryID, session: Session?, now: Date) {
        guard let found = Self.find(id, entries: entries, live: live) else { return nil }
        let tool = found.tool
        toolName = tool.name
        kind = Kind(tool: tool.name)
        content = ToolDetailContent(tool, kind: kind, session: session)
        status = Self.status(of: tool)
        images = tool.images
        output = tool.workLogOutput
        isRunning = Self.isRunning(tool.outcome)
        let start = Self.callStart(of: tool, in: entries) ?? found.seenAt
        if let start, let end = isRunning ? now : found.endedAt {
            let seconds = end.timeIntervalSince(start)
            self.seconds = seconds >= 0 ? seconds : nil
        } else {
            seconds = nil
        }
    }

    /// The sheet's title: what kind of step this was.
    var sheetTitle: String {
        switch kind {
        case .command: "Command"
        case .read: "Read"
        case .edit: "Edit"
        case .write: "Write"
        case .search: toolName == "ls" ? "List" : "Search"
        case .webSearch: "Web search"
        case .webFetch: "Web page"
        case .script: "Script"
        case .git: "Git"
        case .environment: "Environment"
        case .other: toolName
        }
    }

    /// "Exit 0", "Passed", "Failed", or the state when the call has not ended well.
    var statusLabel: String {
        switch status {
        case .succeeded(let code): code.map { "Exit \($0)" } ?? "Passed"
        case .failed(let code, _): code.map { "Exit \($0)" } ?? "Failed"
        case .running: "Running"
        case .interrupted: "Stopped"
        case .uncertain: "Outcome unknown"
        case .unavailable: "Unavailable"
        case .pending: "Waiting"
        case .unknown: "Unknown"
        }
    }

    /// A failed or unresolved call's own words, shown when the view doesn't already show the output that says it.
    /// A view that never draws the output (an edit, a write, an environment change) adds it below the reason.
    var note: String? {
        let reason: String
        switch status {
        case .failed(_, let message): reason = message
        case .interrupted(let text), .uncertain(let text), .unavailable(let text): reason = text
        case .succeeded, .running, .pending, .unknown: return nil
        }
        if content.drawsOutput { return content.isEmpty ? reason : nil }
        guard let output, !output.isBlank, output != reason else { return reason }
        return "\(reason)\n\(output)"
    }

    /// What the copy button puts on the pasteboard: the view's main content.
    var copyText: String { content.copyText }

    // MARK: Reading

    private struct Found {
        let tool: ToolActivity
        /// When the result was committed; nil for a call only the live layer holds.
        let endedAt: Date?
        /// A live call's stand-in start, when nothing else says when it began.
        let seenAt: Date?
    }

    private static func find(_ id: EntryID, entries: [Entry], live: LiveState) -> Found? {
        if let entry = entries.first(where: { $0.id == id }) {
            guard case .tool(let tool) = entry.body else { return nil }
            return Found(tool: tool, endedAt: entry.createdAt, seenAt: nil)
        }
        guard id.rawValue.hasPrefix(liveTag) else { return nil }
        let call = ToolCallID(String(id.rawValue.dropFirst(liveTag.count)))
        for entry in entries.reversed() {
            if case .tool(let tool) = entry.body, tool.id == call {
                return Found(tool: tool, endedAt: entry.createdAt, seenAt: nil)
            }
        }
        guard let tool = live.tools.first(where: { $0.id == call }) else { return nil }
        return Found(tool: tool, endedAt: nil, seenAt: live.message?.createdAt)
    }

    /// The ID a row uses for a call the live layer holds, before it has an entry of its own.
    static func liveID(_ call: ToolCallID) -> EntryID { EntryID(liveTag + call.rawValue) }

    private static let liveTag = "live-"

    private static func status(of tool: ToolActivity) -> Status {
        let code = exitCode(tool)
        switch tool.outcome {
        case .succeeded: return .succeeded(code: code)
        case .failed(let failure): return .failed(code: code, message: failure.message)
        case .running: return .running
        case .interrupted(let interrupted): return .interrupted(reason: interrupted.reason)
        case .uncertain(let uncertain): return .uncertain(reason: uncertain.reason)
        case .unavailable(let reason): return .unavailable(reason: reason)
        case .pending: return .pending
        case .unknown: return .unknown
        }
    }

    /// The `exitCode` Pi's shell tool puts in a command's structured output.
    static func exitCode(_ tool: ToolActivity) -> Int? {
        guard case .object(let fields) = tool.structuredOutput, case .number(let code) = fields["exitCode"] else {
            return nil
        }
        return Int(code)
    }

    private static func callStart(of tool: ToolActivity, in entries: [Entry]) -> Date? {
        for entry in entries {
            guard case .message(let message) = entry.body else { continue }
            for block in message.content {
                if case .toolCall(let call) = block, call.toolCallId == tool.id { return entry.createdAt }
            }
        }
        return nil
    }

    private static func isRunning(_ outcome: ToolOutcome) -> Bool {
        switch outcome {
        case .running, .pending: true
        default: false
        }
    }
}

nonisolated extension ToolDetail {
    /// The info mark a command prints (`ℹ tests 6`) defaults to a blue emoji square in monospace text: ask for the
    /// text glyph instead, dropping any presentation selector the output already had after it.
    static func textPresentation(_ text: String) -> String {
        var result = ""
        var afterInfo = false
        for scalar in text.unicodeScalars {
            if scalar == "\u{2139}" {
                result.unicodeScalars.append(scalar)
                result.unicodeScalars.append("\u{FE0E}")
                afterInfo = true
            } else if scalar == "\u{FE0F}" || scalar == "\u{FE0E}", afterInfo {
                afterInfo = false
            } else {
                result.unicodeScalars.append(scalar)
                afterInfo = false
            }
        }
        return result
    }
}

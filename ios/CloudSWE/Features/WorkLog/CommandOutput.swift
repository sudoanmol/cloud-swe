import Foundation

/// 12 Command output, read from a command's tool entry: what ran, where it ran, how it ended, how long it took and
/// what it wrote. Pure, so it is tested without a screen.
nonisolated struct CommandOutput: Hashable, Sendable {
    enum Exit: Hashable, Sendable {
        case succeeded(code: Int?)
        case failed(code: Int?, message: String)
        case running
        case interrupted(reason: String)
        case uncertain(reason: String)
        case unavailable(reason: String)
        case pending
        case unknown
    }

    let command: String
    /// The folder the call ran in, as the tool reports it or the session's base repository shows it.
    let cwd: String?
    let output: String?
    let exit: Exit
    /// Seconds from the call's message to its result, or to `now` while it still runs.
    let seconds: Double?
    let images: [ImageRef]
    let isRunning: Bool

    /// Nil when the entry is gone, or is not a tool call.
    init?(entries: [Entry], id: EntryID, session: Session?, now: Date) {
        guard let entry = entries.first(where: { $0.id == id }), case .tool(let tool) = entry.body else {
            return nil
        }
        let start = CommandOutput.callStart(of: tool, in: entries)
        command = tool.workLogString("command") ?? tool.name
        cwd = tool.workLogString("cwd") ?? CommandOutput.workingDirectory(session)
        output = tool.workLogOutput
        exit = CommandOutput.exit(of: tool)
        images = tool.images
        isRunning = CommandOutput.isRunning(tool.outcome)
        if let start {
            let end = isRunning ? now : entry.createdAt
            let seconds = end.timeIntervalSince(start)
            self.seconds = seconds >= 0 ? seconds : nil
        } else {
            seconds = nil
        }
    }

    /// "Exit 0", "Exit 2", or the state when there is no code.
    var exitLabel: String {
        switch exit {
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

    /// A failed or unresolved call's own words, shown only when the output has nothing to say.
    var note: String? {
        guard output?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true else { return nil }
        switch exit {
        case .failed(_, let message): return message
        case .interrupted(let reason), .uncertain(let reason), .unavailable(let reason): return reason
        case .succeeded, .running, .pending, .unknown: return nil
        }
    }

    // MARK: Reading

    private static func exit(of tool: ToolActivity) -> Exit {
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
    private static func exitCode(_ tool: ToolActivity) -> Int? {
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

    /// The sandbox root is the session's base repository: show the folder the person knows, not the sandbox path.
    private static func workingDirectory(_ session: Session?) -> String? {
        guard let repo = session?.repos.first(where: \.base) ?? session?.repos.first else { return nil }
        return "~/\(repo.path)"
    }
}

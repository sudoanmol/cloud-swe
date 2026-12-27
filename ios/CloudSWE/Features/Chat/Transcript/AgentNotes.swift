import Foundation

/// What another chat's agent told this one, or the server about a command that went on in the background. The transcript
/// draws it as a quiet row that opens in place.
nonisolated struct AgentNote: Hashable, Sendable {
    enum Source: Hashable, Sendable { case agent, command }

    let source: Source
    /// "Report from Fix the parser", "Command finished after 12 min".
    let title: String
    /// Markdown. Empty when a subagent ended without a word.
    let text: String
    var isExpanded = false
}

nonisolated extension AgentNote {
    /// Nil for a message that is the person's, or their answer. `date` is when it arrived.
    init?(from sender: MessageFrom, text: String, date: Date) {
        switch sender {
        case .person, .question, .secretRequest, .unknown: return nil
        case .task(let chat): self.init(source: .agent, title: "Task from \(chat.title ?? "another chat")", text: text)
        case .message(let chat):
            self.init(source: .agent, title: "Message from \(chat.title ?? "another chat")", text: text)
        case .report(let chat, let report):
            let ended: String? =
                switch report.state.known {
                case .failed: "Failed: \(report.reason ?? "unknown reason")"
                case .cancelled: "Stopped by you"
                case .completed, nil: nil
                }
            self.init(
                source: .agent, title: "Report from \(chat.title ?? "a subagent")",
                text: [ended, text.isEmpty ? nil : text].compactMap(\.self).joined(separator: "\n\n"))
        case .command(let command):
            let shown = "\(command.command)\n\n\(text.isEmpty ? "It has written nothing." : text)"
            self.init(source: .command, title: Self.title(of: command, date: date), text: "~~~~\n\(shown)\n~~~~")
        }
    }

    private static func title(of command: BackgroundCommand, date: Date) -> String {
        let (stands, end): (String, Date) =
            switch command.state {
            case .starting, .running, .unknown: ("still running", command.checkedAt ?? date)
            case .lost(let lost): ("lost", lost.endedAt)
            case .exited(let exited):
                switch exited.termination.known {
                case .stopped: ("stopped", exited.endedAt)
                case .timeout: ("timed out", exited.endedAt)
                case .exit, nil:
                    (exited.exitCode == 0 ? "finished" : "exited with code \(exited.exitCode)", exited.endedAt)
                }
            }
        let seconds = max(0, Int(end.timeIntervalSince(command.startedAt).rounded()))
        return "Command \(stands) after \(seconds < 120 ? "\(seconds) s" : "\((seconds + 30) / 60) min")"
    }

    /// What a subagent said last, from the result of the call that waited for it, without the words around it that are
    /// for the agent. How it ended stays only when that wasn't well.
    static func report(_ output: String) -> String {
        var text = output.replacing(#/^\[Report of your subagent [0-9a-f-]{36}.*\n\n/#, with: "")
        for words in ["State: done", "\n\n", "Its last message:\n"] where text.hasPrefix(words) {
            text.removeFirst(words.count)
        }
        return text
    }
}

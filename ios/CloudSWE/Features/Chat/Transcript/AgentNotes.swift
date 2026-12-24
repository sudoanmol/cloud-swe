import Foundation

/// What the agent is told by others than the person reaches it as a user message too. Another chat's agent sent a
/// subagent's task, its report or a message (`incoming` in `server/src/harness/orchestrator.ts`), or a command that went
/// on in the background has ended or takes long (`wakeText` in `server/src/commands/wakes.ts`). The transcript draws it
/// as a quiet row that opens in place.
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
    /// Nil for any other text.
    init?(message: String) {
        if let note = Self.command(message) {
            self = note
            return
        }
        let start = #/\[(Report of your subagent|Task from session|From session) [0-9a-f-]{36}(?: \("(.+?)"\))?\]:?\s+/#
        guard let match = message.prefixMatch(of: start) else { return nil }
        let sender = match.2.map(String.init)
        var text = String(message[match.range.upperBound...])
        switch match.1 {
        case "Report of your subagent":
            title = "Report from \(sender ?? "a subagent")"
            text = Self.report(text)
        case "Task from session":
            title = "Task from \(sender ?? "another chat")"
            // What the server tells every subagent about its work.
            if let rules = text.range(of: "\n\nYou are a subagent: ", options: .backwards) {
                text.removeSubrange(rules.lowerBound...)
            }
        default:
            title = "Message from \(sender ?? "another chat")"
        }
        self.text = text
        source = .agent
    }

    /// How a command that ran in the background stands: the command and the end of its output, as one block of code.
    private static func command(_ message: String) -> AgentNote? {
        let start = #/\[Your background command [0-9a-f-]{36}: (.+?) after (\d+ (?:s|min))\]\n\nCommand: /#
        guard let match = message.prefixMatch(of: start) else { return nil }
        let title =
            switch match.1 {
            case "exited with code 0": "Command finished after \(match.2)"
            case "running": "Command still running after \(match.2)"
            default: "Command \(match.1) after \(match.2)"
            }
        var shown = String(message[match.range.upperBound...])
        // What the agent may do about one that still runs.
        if match.1.hasPrefix("running"), let advice = shown.range(of: "\n\nYou are ", options: .backwards) {
            shown.removeSubrange(advice.lowerBound...)
        }
        let parts = shown.split(separator: #/\n\n(?:The end of its output:\n|(?=It has written nothing\.$))/#, maxSplits: 1)
        return AgentNote(source: .command, title: title, text: "~~~~\n" + parts.joined(separator: "\n\n") + "\n~~~~")
    }

    /// What a subagent said last, without the words around it that are for the agent. How it ended stays only when that
    /// wasn't well.
    static func report(_ output: String) -> String {
        var text = output.replacing(#/^Report of subagent [0-9a-f-]{36}.*\n\n/#, with: "")
        for words in ["State: done", "\n\n", "Its last message:\n"] where text.hasPrefix(words) {
            text.removeFirst(words.count)
        }
        return text
    }
}

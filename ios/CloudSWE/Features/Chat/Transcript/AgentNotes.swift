import Foundation

/// What another chat's agent sent reaches the agent as a user message too (`incoming` in
/// `server/src/harness/orchestrator.ts`): the task a subagent was given, its report, or a message. The transcript draws
/// it as a quiet row that opens in place, because the person didn't write it.
nonisolated struct AgentNote: Hashable, Sendable {
    /// "Report from Fix the parser".
    let title: String
    /// Markdown. Empty when a subagent ended without a word.
    let text: String
    var isExpanded = false
}

nonisolated extension AgentNote {
    /// Nil for any other text.
    init?(message: String) {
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

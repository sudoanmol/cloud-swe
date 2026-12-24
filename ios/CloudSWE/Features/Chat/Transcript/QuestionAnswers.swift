import Foundation

/// The server hands the agent a question's answer as an ordinary user message (`answerMessage` in
/// `server/src/tools/questions.ts`). The transcript draws it as the questions and the chosen answers, from the
/// question in the session that has them.
nonisolated enum QuestionAnswers {
    /// One question and what was chosen or typed.
    struct Pair: Hashable, Sendable {
        let question: String
        let answer: String
    }

    static let answeredPrefix = "User has answered your questions:"
    static let declinedText = "User declined to answer questions"

    /// Nil when the session no longer lists the question. An empty list is a decline.
    static func pairs(for text: String, in questions: [Question]) -> [Pair]? {
        if text == declinedText { return [] }
        let answered = questions.compactMap(pairs(of:)).filter { pairs in
            pairs.allSatisfy { text.contains("\"\($0.question)\"=\"\($0.answer)\"") }
        }
        return answered.max { $0.count < $1.count }
    }

    private static func pairs(of question: Question) -> [Pair]? {
        guard case .answered(let answered) = question.state else { return nil }
        return answered.answers.compactMap { resolved in
            guard question.questions.indices.contains(resolved.questionIndex) else { return nil }
            let chosen = resolved.selected + [resolved.text].compactMap(\.self)
            return Pair(
                question: question.questions[resolved.questionIndex].question, answer: chosen.joined(separator: ", "))
        }
    }
}

/// A secret request's outcome reaches the agent as a user message too (`secretRequestMessage` in
/// `server/src/environments/secret-requests.ts`), which names the secret and its hosts.
nonisolated enum SecretRequestOutcomes {
    /// The secret's name over "Saved for" its hosts, "Allowed for" them, or "Declined". Nil for any other text.
    static func pair(for text: String) -> QuestionAnswers.Pair? {
        // Neither a secret's name nor a host has a space.
        let start = #/The user (stored|allowed|declined to \w+) the network secret (\S+?)(?: for (.+?))?\. /#
        guard let match = text.prefixMatch(of: start),
            text.hasSuffix("use it exactly like the real key.") || text.hasSuffix("unless they bring it up.")
        else { return nil }
        let name = String(match.2)
        switch (match.1, match.3) {
        case ("stored", let hosts?): return .init(question: name, answer: "Saved for \(hosts)")
        case ("allowed", let hosts?): return .init(question: name, answer: "Allowed for \(hosts)")
        case ("stored", nil), ("allowed", nil): return nil
        default: return .init(question: name, answer: "Declined")
        }
    }
}

nonisolated extension PendingInput {
    /// A waiting message carries no mark of who wrote it, as an entry does (`Entry.isServerWritten`), so its text says.
    var isServerWritten: Bool {
        text.hasPrefix(QuestionAnswers.answeredPrefix) || text == QuestionAnswers.declinedText
            || SecretRequestOutcomes.pair(for: text) != nil || AgentNote(message: text) != nil
    }
}

import Foundation

/// A question's answer reaches the agent as a user message. The transcript draws it as the questions and the chosen
/// answers.
nonisolated enum QuestionAnswers {
    /// One question and what was chosen or typed.
    struct Pair: Hashable, Sendable {
        let question: String
        let answer: String
    }

    /// Nil for a message that answers nothing. An empty list is a decline.
    static func pairs(of sender: MessageFrom) -> [Pair]? {
        switch sender {
        case .question(let question): pairs(of: question)
        case .secretRequest(let request): [pair(of: request)]
        case .person, .task, .message, .report, .command, .unknown: nil
        }
    }

    private static func pairs(of question: Question) -> [Pair]? {
        switch question.state {
        case .declined: []
        case .pending, .unknown: nil
        case .answered(let answered):
            answered.answers.compactMap { resolved in
                guard question.questions.indices.contains(resolved.questionIndex) else { return nil }
                let chosen = resolved.selected + [resolved.text].compactMap(\.self)
                return Pair(
                    question: question.questions[resolved.questionIndex].question, answer: chosen.joined(separator: ", "))
            }
        }
    }

    /// The secret's name over "Saved for" its hosts, "Allowed for" them, or "Declined".
    private static func pair(of request: SecretRequest) -> Pair {
        let hosts = request.hosts.joined(separator: ", ")
        let answer = request.state.known == .declined ? "Declined" : "\(request.saved == true ? "Allowed" : "Saved") for \(hosts)"
        return Pair(question: request.name, answer: answer)
    }
}

import Foundation

/// Structured display pairs for server-written follow-up messages (question answers and secret-request outcomes).
nonisolated enum QuestionAnswers {
    /// One question (or secret name) and what was chosen, typed, or decided.
    struct Pair: Hashable, Sendable {
        let question: String
        let answer: String
    }

    /// Display pairs for a server-written follow-up entry. An empty array means the user declined a question; nil
    /// means an unknown future follow-up kind that should fall back to showing its text.
    static func pairs(for origin: FollowUpOrigin) -> [Pair]? {
        switch origin {
        case .questionAnswer(_, let pairs):
            pairs.map { Pair(question: $0.question, answer: $0.answer) }
        case .secretOutcome(_, let name, let outcome):
            switch outcome {
            case .provided(let hosts):
                [Pair(question: name, answer: "Saved for " + hosts.joined(separator: ", "))]
            case .declined:
                [Pair(question: name, answer: "Declined")]
            case .unknown:
                nil
            }
        case .unknown:
            nil
        }
    }
}

nonisolated extension Entry {
    /// A user-role message the server wrote for the person: a question's answer or a secret request's outcome. It
    /// belongs to the turn that asked, so it never starts a turn of its own, but it does start a new run of the agent
    /// there: the server steers it in, which starts a run when the agent had stopped to wait.
    var isServerWritten: Bool {
        guard case .message(let message) = body, message.role.known == .user else { return false }
        return message.followUp != nil
    }
}

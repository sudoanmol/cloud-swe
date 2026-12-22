import Foundation

/// The server hands the agent a question's answer as an ordinary user message, written by `answerMessage` in
/// `protocol/src/interaction.ts`. The transcript shows that message as the questions and the chosen answers, so
/// this rebuilds the same text from `Session.questions` and matches on it.
nonisolated enum QuestionAnswers {
    /// One question and what was chosen or typed.
    struct Pair: Hashable, Sendable {
        let question: String
        let answer: String
    }

    static let answeredPrefix = "User has answered your questions:"
    static let declinedText = "User declined to answer questions"

    /// Whether a user message is one the server wrote for an answer or a decline.
    static func isAnswer(_ text: String) -> Bool {
        text.hasPrefix(answeredPrefix) || text == declinedText
    }

    /// The questions and answers a server-written message stands for, or nil when it matches none of the decided
    /// questions the session still lists. An empty list is a decline.
    static func pairs(for text: String, in questions: [Question]) -> [Pair]? {
        if text == declinedText { return [] }
        for question in questions {
            guard case .answered(let answered) = question.state, message(for: question.questions, answered) == text
            else { continue }
            return answered.answers.compactMap { resolved in
                guard question.questions.indices.contains(resolved.questionIndex) else { return nil }
                return Pair(
                    question: question.questions[resolved.questionIndex].question,
                    answer: (resolved.selected + (resolved.text.map { [$0] } ?? [])).joined(separator: ", "))
            }
        }
        return nil
    }

    /// `answerMessage` for an answered question.
    static func message(for items: [QuestionItem], _ answered: Question.Answered) -> String {
        var segments = answered.answers.map { resolved in
            let answer = (resolved.selected + (resolved.text.map { [$0] } ?? [])).joined(separator: ", ")
            let question = items.indices.contains(resolved.questionIndex) ? items[resolved.questionIndex].question : ""
            let segment = "\"\(question)\"=\"\(answer)\""
            return resolved.notes.map { "\(segment). user notes: \($0)." } ?? "\(segment)."
        }
        if let note = answered.globalNote { segments.append("global note: \(note).") }
        return "\(answeredPrefix) \(segments.joined(separator: " ")) You can now continue with the user's answers in mind."
    }
}

nonisolated extension Entry {
    /// A user-role message the server wrote for the person: a question's answer or a secret request's outcome. It
    /// belongs to the turn that asked, so it never starts a turn of its own, but it does start a new run of the agent
    /// there: the server steers it in, which starts a run when the agent had stopped to wait.
    var isServerWritten: Bool {
        guard case .message(let message) = body, message.role.known == .user else { return false }
        let text = message.content.compactMap { block -> String? in
            if case .text(let text) = block, !text.isEmpty { text } else { nil }
        }.joined(separator: "\n\n")
        return QuestionAnswers.isAnswer(text) || SecretRequestOutcomes.isOutcome(text)
    }
}

/// The server hands the agent a secret request's outcome as an ordinary user message too, written by
/// `secretRequestMessage` in `protocol/src/environments.ts`. It names the secret and its hosts, so it is matched by
/// its fixed start and end.
nonisolated enum SecretRequestOutcomes {
    private struct Outcome {
        let prefix: String
        let suffix: String
        /// What the transcript says before the hosts; nil for a decline, which names none.
        let shown: String?
    }

    private static let use = "use it exactly like the real key."
    private static let leave = "Don't ask for it again unless they bring it up."

    private static let outcomes = [
        Outcome(prefix: "The user stored the network secret ", suffix: use, shown: "Saved for "),
        Outcome(prefix: "The user allowed the network secret ", suffix: use, shown: "Allowed for "),
        Outcome(prefix: "The user declined to provide the network secret ", suffix: leave, shown: nil),
        Outcome(prefix: "The user declined to allow the network secret ", suffix: leave, shown: nil),
    ]

    private static func outcome(of text: String) -> Outcome? {
        outcomes.first { text.hasPrefix($0.prefix) && text.hasSuffix($0.suffix) }
    }

    /// Whether a user message is one the server wrote when a secret request was answered or declined.
    static func isOutcome(_ text: String) -> Bool {
        outcome(of: text) != nil
    }

    /// What the transcript shows for an outcome, drawn like an answer: the secret's name over "Saved for" its hosts,
    /// "Allowed for" them, or "Declined". The text is written for the agent ("Commands you start from now on…"), so the
    /// person never sees it as their own message. Nil for any other text.
    static func pair(for text: String) -> QuestionAnswers.Pair? {
        guard let outcome = outcome(of: text) else { return nil }
        // Neither a secret's name nor a host has a space, so the first sentence is "NAME" or "NAME for HOSTS".
        let rest = text.dropFirst(outcome.prefix.count)
        guard let end = rest.range(of: ". ") else { return nil }
        let sentence = rest[..<end.lowerBound]
        let hosts = sentence.range(of: " for ")
        let name = String(sentence[..<(hosts?.lowerBound ?? sentence.endIndex)])
        guard let shown = outcome.shown else { return .init(question: name, answer: "Declined") }
        guard let hosts else { return nil }
        return .init(question: name, answer: shown + sentence[hosts.upperBound...])
    }
}

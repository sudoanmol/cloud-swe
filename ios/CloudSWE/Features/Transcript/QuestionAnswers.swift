import Foundation

/// The server hands the agent a question's answer as an ordinary user message, written by `answerMessage` in
/// `protocol/src/interaction.ts`. The transcript shows that message as the questions and the chosen answers (10b), so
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

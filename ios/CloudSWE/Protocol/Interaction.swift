import Foundation

typealias QuestionID = Identifier<Question>

/// How long an answer may be (`QUESTION_LIMITS`).
nonisolated enum QuestionLimits {
    static let answer = 8000
    static let note = 2000
}

/// The agent's questions to the user from one `ask_user_question` call: open, answered or declined.
nonisolated struct Question: Hashable, Sendable, Decodable, Identifiable {
    let id: QuestionID
    var questions: [QuestionItem]
    let createdAt: Date
    var state: State

    enum State: Hashable, Sendable {
        case pending
        case answered(Answered)
        case declined
        case unknown(String)
    }

    struct Answered: Hashable, Sendable, Decodable {
        let answers: [ResolvedAnswer]
        let globalNote: String?
    }

    private enum CodingKeys: CodingKey { case id, questions, createdAt, state }
}

nonisolated extension Question {
    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(QuestionID.self, forKey: .id)
        questions = try container.decode([QuestionItem].self, forKey: .questions)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        switch try container.decode(String.self, forKey: .state) {
        case "pending": state = .pending
        case "answered": state = .answered(try Answered(from: decoder))
        case "declined": state = .declined
        case let tag: state = .unknown(tag)
        }
    }
}

/// One question with its options. The app adds its own "Other" row for a typed answer.
nonisolated struct QuestionItem: Hashable, Sendable, Decodable {
    struct Option: Hashable, Sendable, Decodable {
        let label: String
        let description: String
        /// Dropped once the question is answered.
        var preview: String?
    }

    let question: String
    let header: String
    var options: [Option]
    let multiSelect: Bool
}

/// How the server recorded one question's answer: the chosen labels, typed text and notes.
nonisolated struct ResolvedAnswer: Hashable, Sendable, Decodable {
    let questionIndex: Int
    let selected: [String]
    let text: String?
    let notes: String?
}

/// `POST /v1/sessions/:sessionId/questions/:questionId`: every question answered once, or a decline.
nonisolated enum AnswerQuestionRequest: Hashable, Sendable, Encodable {
    case answers([AnswerItem], globalNote: String? = nil)
    case decline

    private enum CodingKeys: CodingKey { case answers, globalNote, decline }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .answers(let answers, let globalNote):
            try container.encode(answers, forKey: .answers)
            try container.encodeIfPresent(globalNote, forKey: .globalNote)
        case .decline:
            try container.encode(true, forKey: .decline)
        }
    }
}

/// One question's answer: options by index and/or typed text, with optional notes. A single-select question takes
/// exactly one of an option or text.
nonisolated struct AnswerItem: Hashable, Sendable, Encodable {
    var questionIndex: Int
    var optionIndexes: [Int] = []
    var text: String?
    var notes: String?
}

/// A task on the agent's list from its `todo` tool.
nonisolated struct Todo: Hashable, Sendable, Decodable, Identifiable {
    enum Status: String, Hashable, Sendable, Decodable {
        case pending
        case inProgress = "in_progress"
        case completed
    }

    let id: Int
    let subject: String
    let description: String?
    let status: Open<Status>
}

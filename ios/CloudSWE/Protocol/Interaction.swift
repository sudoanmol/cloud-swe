import Foundation

nonisolated enum QuestionTag {}
typealias QuestionID = Identifier<QuestionTag>

/// `QUESTION_LIMITS`: what one `ask_user_question` call may hold, and how long an answer may be.
nonisolated enum QuestionLimits {
    static let questions = 4
    static let question = 1000
    static let header = 16
    static let minOptions = 2
    static let options = 4
    static let label = 60
    static let description = 500
    static let preview = 8000
    static let answer = 8000
    static let note = 2000
    /// Questions a session can hold open; past it the agent is told to wait.
    static let open = 80
}

/// The agent's questions to the user from one `ask_user_question` call: open, answered or declined.
nonisolated struct Question: Hashable, Sendable, Codable, Identifiable {
    let id: QuestionID
    let questions: [QuestionItem]
    let createdAt: Date
    let state: State

    enum State: Hashable, Sendable {
        case pending
        case answered(Answered)
        case declined(decidedAt: Date)
        case unknown(UnknownVariant)
    }

    struct Answered: Hashable, Sendable, Codable {
        let answers: [ResolvedAnswer]
        let globalNote: String?
        let decidedAt: Date
    }

    private enum CodingKeys: String, CodingKey { case id, questions, createdAt, state, decidedAt }

    init(id: QuestionID, questions: [QuestionItem], createdAt: Date, state: State) {
        self.id = id
        self.questions = questions
        self.createdAt = createdAt
        self.state = state
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(QuestionID.self, forKey: .id)
        questions = try container.decode([QuestionItem].self, forKey: .questions)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        let tag = try container.decode(String.self, forKey: .state)
        switch tag {
        case "pending": state = .pending
        case "answered": state = .answered(try Answered(from: decoder))
        case "declined": state = .declined(decidedAt: try container.decode(Date.self, forKey: .decidedAt))
        default: state = .unknown(try UnknownVariant(from: decoder, tag: tag))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = state { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(questions, forKey: .questions)
        try container.encode(createdAt, forKey: .createdAt)
        switch state {
        case .pending:
            try container.encode("pending", forKey: .state)
        case .answered(let answered):
            try answered.encode(to: encoder)
            try container.encode("answered", forKey: .state)
        case .declined(let decidedAt):
            try container.encode("declined", forKey: .state)
            try container.encode(decidedAt, forKey: .decidedAt)
        case .unknown:
            break
        }
    }
}

/// One question with its options. The app adds its own "Other" row for a typed answer.
nonisolated struct QuestionItem: Hashable, Sendable, Codable {
    struct Option: Hashable, Sendable, Codable {
        let label: String
        let description: String
        /// Dropped once the question is answered.
        let preview: String?
    }

    let question: String
    let header: String
    let options: [Option]
    let multiSelect: Bool
}

/// How the server recorded one question's answer: the chosen labels, typed text and notes.
nonisolated struct ResolvedAnswer: Hashable, Sendable, Codable {
    let questionIndex: Int
    let selected: [String]
    let text: String?
    let notes: String?
}

/// `POST /v1/sessions/:sessionId/questions/:questionId`: every question answered once, or a decline.
nonisolated enum AnswerQuestionRequest: Hashable, Sendable, Encodable {
    case answers([AnswerItem], globalNote: String? = nil)
    case decline

    private enum CodingKeys: String, CodingKey { case answers, globalNote, decline }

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

/// `TODO_LIMITS`.
nonisolated enum TodoLimits {
    static let tasks = 100
    static let subject = 500
    static let description = 2000
    static let activeForm = 200
}

/// A task on the agent's list from its `todo` tool.
nonisolated struct Todo: Hashable, Sendable, Codable, Identifiable {
    enum Status: String, Hashable, Sendable, Codable, CaseIterable {
        case pending
        case inProgress = "in_progress"
        case completed
    }

    let id: Int
    let subject: String
    let description: String?
    /// The present-continuous label shown while the task is in progress.
    let activeForm: String?
    let status: Open<Status>
    let blockedBy: [Int]
}

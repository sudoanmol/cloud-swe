import Foundation

/// Who a message to the agent is from, with what it is about as that was then (`MessageFrom`). Everything but `person`
/// reached the agent without the person sending a message.
nonisolated enum MessageFrom: Hashable, Sendable {
    case person
    /// The person's answer to the agent's questions, or their refusal.
    case question(Question)
    /// What the person decided on a request for a network secret.
    case secretRequest(SecretRequest)
    /// Another agent's words to this one: the task it gave, or a message.
    case task(Chat)
    case message(Chat)
    /// A subagent is done. The text is the start of its last message, and can be empty.
    case report(Chat, Report)
    /// A background command ended, or still runs after a while. The text is the end of its output, and can be empty.
    case command(BackgroundCommand)
    case unknown(String)

    struct Chat: Hashable, Sendable, Decodable {
        let sessionId: SessionID
        let title: String?
    }

    struct Report: Hashable, Sendable, Decodable {
        enum State: String, Hashable, Sendable, Decodable { case completed, failed, cancelled }

        let state: Open<State>
        /// Why it failed.
        var reason: String?
    }
}

nonisolated extension MessageFrom: Decodable {
    private enum CodingKeys: CodingKey { case kind, question, request, command }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "person": self = .person
        case "question": self = .question(try container.decode(Question.self, forKey: .question))
        case "secret_request": self = .secretRequest(try container.decode(SecretRequest.self, forKey: .request))
        case "task": self = .task(try Chat(from: decoder))
        case "message": self = .message(try Chat(from: decoder))
        case "report": self = .report(try Chat(from: decoder), try Report(from: decoder))
        case "command": self = .command(try container.decode(BackgroundCommand.self, forKey: .command))
        case let kind: self = .unknown(kind)
        }
    }
}

import Foundation

/// `HISTORY_PAGE_LIMIT` and `SNAPSHOT_TOOLS_LIMIT`.
nonisolated enum HistoryLimits {
    /// Entries in a history page, a snapshot's history and an `entries` event.
    static let page = 100
    static let snapshotTools = 100
}

/// One block of a message.
nonisolated enum ContentBlock: Hashable, Sendable, Codable {
    case text(String)
    case reasoning(String)
    case toolCall(ToolCall)
    case image(ImageRef)
    case unknown(UnknownVariant)

    struct ToolCall: Hashable, Sendable, Codable {
        let toolCallId: ToolCallID
        let name: String
        let arguments: [String: JSONValue]
    }

    private enum CodingKeys: String, CodingKey { case kind, text }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "text": self = .text(try container.decode(String.self, forKey: .text))
        case "reasoning": self = .reasoning(try container.decode(String.self, forKey: .text))
        case "tool_call": self = .toolCall(try ToolCall(from: decoder))
        case "image": self = .image(try ImageRef(from: decoder))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try container.encode("text", forKey: .kind)
            try container.encode(text, forKey: .text)
        case .reasoning(let text):
            try container.encode("reasoning", forKey: .kind)
            try container.encode(text, forKey: .text)
        case .toolCall(let call):
            try call.encode(to: encoder)
            try container.encode("tool_call", forKey: .kind)
        case .image(let image):
            try image.encode(to: encoder)
            try container.encode("image", forKey: .kind)
        case .unknown:
            break
        }
    }
}

/// Where a tool call stands. `uncertain` is provisional: the server can't tell yet whether the command ran.
nonisolated enum ToolOutcome: Hashable, Sendable, Codable {
    case unavailable(reason: String)
    case pending
    case running(output: String?)
    case succeeded(output: String?)
    case failed(Failed)
    case interrupted(Interrupted)
    case uncertain(Uncertain)
    case unknown(UnknownVariant)

    struct Failed: Hashable, Sendable, Codable {
        let message: String
        let output: String?
    }

    struct Interrupted: Hashable, Sendable, Codable {
        let reason: String
        let output: String?
    }

    struct Uncertain: Hashable, Sendable, Codable {
        let operationId: OperationID
        let reason: String
        let output: String?
    }

    private enum CodingKeys: String, CodingKey { case kind, reason, output }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "unavailable": self = .unavailable(reason: try container.decode(String.self, forKey: .reason))
        case "pending": self = .pending
        case "running": self = .running(output: try container.decodeIfPresent(String.self, forKey: .output))
        case "succeeded": self = .succeeded(output: try container.decodeIfPresent(String.self, forKey: .output))
        case "failed": self = .failed(try Failed(from: decoder))
        case "interrupted": self = .interrupted(try Interrupted(from: decoder))
        case "uncertain": self = .uncertain(try Uncertain(from: decoder))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .unavailable(let reason):
            try container.encode("unavailable", forKey: .kind)
            try container.encode(reason, forKey: .reason)
        case .pending:
            try container.encode("pending", forKey: .kind)
        case .running(let output):
            try container.encode("running", forKey: .kind)
            try container.encodeIfPresent(output, forKey: .output)
        case .succeeded(let output):
            // Nullable, not optional: always written.
            try container.encode("succeeded", forKey: .kind)
            try container.encode(output, forKey: .output)
        case .failed(let payload):
            try payload.encode(to: encoder)
            try container.encode("failed", forKey: .kind)
        case .interrupted(let payload):
            try payload.encode(to: encoder)
            try container.encode("interrupted", forKey: .kind)
        case .uncertain(let payload):
            try payload.encode(to: encoder)
            try container.encode("uncertain", forKey: .kind)
        case .unknown:
            break
        }
    }
}

/// A call a code-mode script made inside one tool call.
nonisolated struct NestedCallSummary: Hashable, Sendable, Codable, Identifiable {
    enum Status: String, Hashable, Sendable, Codable, CaseIterable {
        case running, succeeded, failed, interrupted
    }

    let localId: Int
    let name: String
    let argumentsPreview: String
    let status: Open<Status>
    let durationMs: Double?
    let error: String?

    var id: Int { localId }
}

/// One tool call: committed in a `tool` entry, or running in the live layer.
nonisolated struct ToolActivity: Hashable, Sendable, Codable, Identifiable {
    let toolCallId: ToolCallID
    let parentToolCallId: ToolCallID?
    let taskId: String?
    let name: String
    let arguments: [String: JSONValue]?
    let outcome: ToolOutcome
    let structuredOutput: JSONValue?
    let details: JSONValue?
    let nestedCalls: [NestedCallSummary]
    /// Images the tool returned, in order.
    let images: [ImageRef]

    var id: ToolCallID { toolCallId }
}

/// Structured origin of a user-role message written by the server for a decided question or secret request.
nonisolated enum FollowUpOrigin: Hashable, Sendable, Codable {
    struct Pair: Hashable, Sendable, Codable {
        let question: String
        let answer: String
    }

    enum SecretOutcome: Hashable, Sendable, Codable {
        case provided(hosts: [String])
        case declined
        case unknown(UnknownVariant)

        private enum CodingKeys: String, CodingKey { case state, hosts }

        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            let state = try container.decode(String.self, forKey: .state)
            switch state {
            case "provided": self = .provided(hosts: try container.decode([String].self, forKey: .hosts))
            case "declined": self = .declined
            default: self = .unknown(try UnknownVariant(from: decoder, tag: state))
            }
        }

        func encode(to encoder: any Encoder) throws {
            if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
            var container = encoder.container(keyedBy: CodingKeys.self)
            switch self {
            case .provided(let hosts):
                try container.encode("provided", forKey: .state)
                try container.encode(hosts, forKey: .hosts)
            case .declined:
                try container.encode("declined", forKey: .state)
            case .unknown:
                break
            }
        }
    }

    case questionAnswer(questionId: QuestionID, pairs: [Pair])
    case secretOutcome(requestId: SecretRequestID, name: String, outcome: SecretOutcome)
    case unknown(UnknownVariant)

    private enum CodingKeys: String, CodingKey { case kind, questionId, pairs, requestId, name, outcome }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "question_answer":
            self = .questionAnswer(
                questionId: try container.decode(QuestionID.self, forKey: .questionId),
                pairs: try container.decode([Pair].self, forKey: .pairs)
            )
        case "secret_outcome":
            self = .secretOutcome(
                requestId: try container.decode(SecretRequestID.self, forKey: .requestId),
                name: try container.decode(String.self, forKey: .name),
                outcome: try container.decode(SecretOutcome.self, forKey: .outcome)
            )
        default:
            self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .questionAnswer(let questionId, let pairs):
            try container.encode("question_answer", forKey: .kind)
            try container.encode(questionId, forKey: .questionId)
            try container.encode(pairs, forKey: .pairs)
        case .secretOutcome(let requestId, let name, let outcome):
            try container.encode("secret_outcome", forKey: .kind)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(name, forKey: .name)
            try container.encode(outcome, forKey: .outcome)
        case .unknown:
            break
        }
    }
}

/// A committed transcript entry. Its ID is stable but its content is not: a tool entry comes again when its outcome
/// changes, and replaces the one held.
nonisolated struct Entry: Hashable, Sendable, Codable, Identifiable {
    let id: EntryID
    let createdAt: Date
    let body: Body

    enum Body: Hashable, Sendable {
        /// A Pi record with no app projection, such as a compaction (`pi.compaction`).
        case native(Native)
        case message(Message)
        case tool(ToolActivity)
        case unknown(UnknownVariant)
    }

    struct Native: Hashable, Sendable, Codable {
        let nativeKind: String
        let payload: JSONValue
    }

    struct Message: Hashable, Sendable, Codable {
        enum Role: String, Hashable, Sendable, Codable, CaseIterable { case user, assistant }
        enum Status: String, Hashable, Sendable, Codable, CaseIterable { case committed, interrupted }

        /// How a message the person sent reached the agent (`SentMessage`). Nil on the agent's messages, on the
        /// server's own, and on messages stored before the server marked them: then it isn't known.
        struct Sent: Hashable, Sendable, Codable {
            /// The operation ID of the request that sent it: a message shown while it waited is matched to its entry
            /// by this.
            let operationId: OperationID
            /// Pi took it into a run that was already going, so it continues that turn rather than starting one.
            let steered: Bool
        }

        let role: Open<Role>
        let content: [ContentBlock]
        let status: Open<Status>
        let sent: Sent?
        let followUp: FollowUpOrigin?

        init(
            role: Open<Role>, content: [ContentBlock], status: Open<Status>, sent: Sent? = nil,
            followUp: FollowUpOrigin? = nil
        ) {
            self.role = role
            self.content = content
            self.status = status
            self.sent = sent
            self.followUp = followUp
        }
    }

    private enum CodingKeys: String, CodingKey { case id, createdAt, kind }

    init(id: EntryID, createdAt: Date, body: Body) {
        self.id = id
        self.createdAt = createdAt
        self.body = body
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(EntryID.self, forKey: .id)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "native": body = .native(try Native(from: decoder))
        case "message": body = .message(try Message(from: decoder))
        case "tool": body = .tool(try ToolActivity(from: decoder))
        default: body = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        let kind: String
        switch body {
        case .native(let payload): try payload.encode(to: encoder); kind = "native"
        case .message(let payload): try payload.encode(to: encoder); kind = "message"
        case .tool(let payload): try payload.encode(to: encoder); kind = "tool"
        case .unknown(let variant): return try variant.encode(to: encoder)
        }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind, forKey: .kind)
        try container.encode(id, forKey: .id)
        try container.encode(createdAt, forKey: .createdAt)
    }
}

/// A page of committed entries, oldest first. `nextCursor` pages back to older ones.
nonisolated struct HistoryResponse: Hashable, Sendable, Codable {
    let entries: [Entry]
    let nextCursor: Cursor?
}

/// What is happening now and not yet committed. Each value replaces the last one whole.
nonisolated struct LiveState: Hashable, Sendable, Codable {
    /// The assistant message Pi is streaming; null between messages.
    struct Message: Hashable, Sendable, Codable {
        let createdAt: Date
        let content: [ContentBlock]
    }

    let message: Message?
    let tools: [ToolActivity]
    let toolsTruncated: Bool
}

/// `GET …/c/:conversationId/history` and `GET /v1/sessions`. Without a limit the server sends 50.
nonisolated struct PageQuery: Hashable, Sendable {
    var cursor: Cursor?
    var limit: Int?

    var queryItems: [URLQueryItem] {
        var items: [URLQueryItem] = []
        if let cursor { items.append(URLQueryItem(name: "cursor", value: cursor.rawValue)) }
        if let limit { items.append(URLQueryItem(name: "limit", value: String(limit))) }
        return items
    }
}

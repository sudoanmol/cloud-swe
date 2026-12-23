import Foundation

nonisolated enum HistoryLimits {
    /// `HISTORY_PAGE_LIMIT`: entries in a history page, a snapshot's history and an `entries` event.
    static let page = 100
}

/// One block of a message.
nonisolated enum ContentBlock: Hashable, Sendable, Decodable {
    case text(String)
    case reasoning(String)
    case toolCall(ToolCall)
    case image(ImageRef)
    case unknown(String)

    struct ToolCall: Hashable, Sendable, Decodable {
        let toolCallId: ToolCallID
        let name: String
        let arguments: [String: JSONValue]
    }

    private enum CodingKeys: CodingKey { case kind, text }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "text": self = .text(try container.decode(String.self, forKey: .text))
        case "reasoning": self = .reasoning(try container.decode(String.self, forKey: .text))
        case "tool_call": self = .toolCall(try ToolCall(from: decoder))
        case "image": self = .image(try ImageRef(from: decoder))
        case let kind: self = .unknown(kind)
        }
    }
}

/// Where a tool call stands. `uncertain` is provisional: the server can't tell yet whether the command ran.
nonisolated enum ToolOutcome: Hashable, Sendable, Decodable {
    case unavailable(reason: String)
    case pending
    case running(output: String?)
    case succeeded(output: String?)
    case failed(Failed)
    case interrupted(Interrupted)
    case uncertain(Uncertain)
    case unknown(String)

    struct Failed: Hashable, Sendable, Decodable {
        let message: String
        let output: String?
    }

    struct Interrupted: Hashable, Sendable, Decodable {
        let reason: String
        let output: String?
    }

    struct Uncertain: Hashable, Sendable, Decodable {
        let operationId: OperationID
        let reason: String
        let output: String?
    }

    private enum CodingKeys: CodingKey { case kind, reason, output }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "unavailable": self = .unavailable(reason: try container.decode(String.self, forKey: .reason))
        case "pending": self = .pending
        case "running": self = .running(output: try container.decodeIfPresent(String.self, forKey: .output))
        case "succeeded": self = .succeeded(output: try container.decodeIfPresent(String.self, forKey: .output))
        case "failed": self = .failed(try Failed(from: decoder))
        case "interrupted": self = .interrupted(try Interrupted(from: decoder))
        case "uncertain": self = .uncertain(try Uncertain(from: decoder))
        case let kind: self = .unknown(kind)
        }
    }
}

/// A call a code-mode script made inside one tool call.
nonisolated struct NestedCallSummary: Hashable, Sendable, Decodable, Identifiable {
    enum Status: String, Hashable, Sendable, Decodable {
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
nonisolated struct ToolActivity: Hashable, Sendable, Decodable, Identifiable {
    let toolCallId: ToolCallID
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

/// A committed transcript entry. Its ID is stable but its content is not: a tool entry comes again when its outcome
/// changes, and replaces the one held.
nonisolated struct Entry: Hashable, Sendable, Decodable, Identifiable {
    let id: EntryID
    let createdAt: Date
    let body: Body

    enum Body: Hashable, Sendable {
        /// A Pi record with no app projection, such as a compaction (`pi.compaction`).
        case native(Native)
        case message(Message)
        case tool(ToolActivity)
        case unknown(String)
    }

    struct Native: Hashable, Sendable, Decodable {
        let nativeKind: String
        let payload: JSONValue
    }

    struct Message: Hashable, Sendable, Decodable {
        enum Role: String, Hashable, Sendable, Decodable { case user, assistant }
        enum Status: String, Hashable, Sendable, Decodable { case committed, interrupted }

        /// How a message the person sent reached the agent (`SentMessage`). Nil on the agent's messages, on the
        /// server's own, and on messages stored before the server marked them: then it isn't known.
        struct Sent: Hashable, Sendable, Decodable {
            /// The operation ID of the request that sent it: a message shown while it waited is matched to its entry
            /// by this.
            let operationId: OperationID
            /// Pi took it into a run that was already going, so it continues that turn rather than starting one.
            let steered: Bool
        }

        let role: Open<Role>
        let content: [ContentBlock]
        let status: Open<Status>
        var sent: Sent?
    }

    private enum CodingKeys: CodingKey { case id, createdAt, kind }
}

nonisolated extension Entry {
    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(EntryID.self, forKey: .id)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        switch try container.decode(String.self, forKey: .kind) {
        case "native": body = .native(try Native(from: decoder))
        case "message": body = .message(try Message(from: decoder))
        case "tool": body = .tool(try ToolActivity(from: decoder))
        case let kind: body = .unknown(kind)
        }
    }
}

/// A page of committed entries, oldest first. `nextCursor` pages back to older ones.
nonisolated struct HistoryResponse: Hashable, Sendable, Decodable {
    let entries: [Entry]
    let nextCursor: Cursor?
}

/// What is happening now and not yet committed. Each value replaces the last one whole.
nonisolated struct LiveState: Hashable, Sendable, Decodable {
    /// The assistant message Pi is streaming; null between messages.
    struct Message: Hashable, Sendable, Decodable {
        let createdAt: Date
        let content: [ContentBlock]
    }

    let message: Message?
    let tools: [ToolActivity]
}

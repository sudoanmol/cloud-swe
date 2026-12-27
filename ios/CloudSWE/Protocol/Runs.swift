import Foundation

/// Why a run failed, or why the server is waiting to retry it.
nonisolated enum RunFailureCode: String, Hashable, Sendable, Codable {
    case rateLimited = "rate_limited"
    case overloaded
    case contextOverflow = "context_overflow"
    case auth
    case billing
    /// The provider's policy check blocked the request; a retry may be blocked too.
    case refused
    /// The model kept sending empty answers, or ones that were cut off.
    case unfinished
    case `internal`
    case unknown
}

/// What a chat waits for after its run has ended.
nonisolated enum WaitReason: String, Hashable, Sendable, Codable {
    case subagents
    /// A command that went on in the background.
    case command
}

/// The active conversation's run: the oldest running input, or the last admitted input's outcome when none is pending.
nonisolated enum RunState: Hashable, Sendable, Codable {
    case idle
    case running(RunID)
    /// Asked to stop; not stopped until `cancelled` arrives.
    case cancelling(RunID)
    case completed(RunID)
    case cancelled(RunID)
    /// The run ended, and another starts by itself when what it left behind is done. It can be cancelled meanwhile.
    case waiting(Waiting)
    /// The server is waiting out a transient provider failure and will try again by itself.
    case retrying(Retrying)
    case failed(Failure)
    case uncertain(Uncertain)
    case unknown(String)

    struct Waiting: Hashable, Sendable, Codable {
        let runId: RunID
        let `for`: Open<WaitReason>
    }

    struct Retrying: Hashable, Sendable, Codable {
        let runId: RunID
        let code: Open<RunFailureCode>
        let message: String
        let nextAttemptAt: Date
    }

    struct Failure: Hashable, Sendable, Codable {
        let runId: RunID
        let code: Open<RunFailureCode>
        let message: String
        /// What the run left behind that starts another one, until the run is cancelled.
        var `for`: Open<WaitReason>?
    }

    struct Uncertain: Hashable, Sendable, Codable {
        let runId: RunID
        let operationId: OperationID
        let reason: String
    }

    /// Something goes on, or starts by itself. The server archives such a chat only once it is stopped.
    var isWorking: Bool {
        switch self {
        case .running, .cancelling, .retrying, .waiting: true
        case .failed(let failure): failure.for != nil
        default: false
        }
    }

    private enum CodingKeys: CodingKey { case kind, runId }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "idle": self = .idle
        case "running": self = .running(try container.decode(RunID.self, forKey: .runId))
        case "cancelling": self = .cancelling(try container.decode(RunID.self, forKey: .runId))
        case "completed": self = .completed(try container.decode(RunID.self, forKey: .runId))
        case "cancelled": self = .cancelled(try container.decode(RunID.self, forKey: .runId))
        case "waiting": self = .waiting(try Waiting(from: decoder))
        case "retrying": self = .retrying(try Retrying(from: decoder))
        case "failed": self = .failed(try Failure(from: decoder))
        case "uncertain": self = .uncertain(try Uncertain(from: decoder))
        case let kind: self = .unknown(kind)
        }
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind, forKey: .kind)
        switch self {
        case .idle, .unknown: break
        case .running(let id), .cancelling(let id), .completed(let id), .cancelled(let id):
            try container.encode(id, forKey: .runId)
        case .waiting(let payload): try payload.encode(to: encoder)
        case .retrying(let payload): try payload.encode(to: encoder)
        case .failed(let payload): try payload.encode(to: encoder)
        case .uncertain(let payload): try payload.encode(to: encoder)
        }
    }

    private var kind: String {
        switch self {
        case .idle: "idle"
        case .running: "running"
        case .cancelling: "cancelling"
        case .completed: "completed"
        case .cancelled: "cancelled"
        case .waiting: "waiting"
        case .retrying: "retrying"
        case .failed: "failed"
        case .uncertain: "uncertain"
        case .unknown(let kind): kind
        }
    }
}

/// How a message joins the conversation. Closed, as a request sends it; responses read it through `Open`.
nonisolated enum MessageMode: String, Hashable, Sendable, Codable {
    /// Refused with `session_busy` while a run is going (the server's default).
    case reject
    /// Delivered at the agent's next step, or starts a run when idle. A tap on Send during a run sends this way.
    case steer
    /// Runs as its own turn after the current one ends. The send button's hold menu sends it.
    case followUp
}

/// `MessageText`'s limit.
nonisolated enum MessageLimits {
    static let text = 64_000
}

/// An admitted message or cancellation. Admission, not completion.
nonisolated struct OperationReceipt: Hashable, Sendable, Decodable {
    let operationId: OperationID
    let conversationId: ConversationID
    let runId: RunID
    /// Always `accepted`.
    let status: String
}

/// A queued message a cancellation withdrew, to put back in the composer with its images.
nonisolated struct RestoredMessage: Hashable, Sendable, Decodable, Identifiable {
    let operationId: OperationID
    let mode: Open<MessageMode>
    let text: String
    let attachments: [AttachmentID]

    var id: OperationID { operationId }
}

/// The answer to `POST …/cancel`, and to an operation lookup of a cancellation.
nonisolated struct CancelRunResponse: Hashable, Sendable, Decodable {
    let operationId: OperationID
    let conversationId: ConversationID
    let runId: RunID
    let status: String
    let restoredMessages: [RestoredMessage]
}

/// The answer to `POST …/rewind`. `conversationId` is the new active conversation.
nonisolated struct RewindReceipt: Hashable, Sendable, Decodable {
    let operationId: OperationID
    let conversationId: ConversationID
    let status: String
}

/// `POST …/c/:conversationId/messages`. Upload the attachments first; the text is still required and not blank.
nonisolated struct SubmitMessageRequest: Hashable, Sendable, Codable {
    var operationId: OperationID
    var mode: MessageMode
    var text: String
    var attachments: [AttachmentID]?
}

/// `POST …/c/:conversationId/cancel`: one pending input, by its run ID.
nonisolated struct CancelRunRequest: Hashable, Sendable, Codable {
    var operationId: OperationID
    var runId: RunID
}

/// `POST …/c/:conversationId/rewind`: `before` and every entry after it leave the conversation.
nonisolated struct RewindRequest: Hashable, Sendable, Codable {
    var operationId: OperationID
    var before: EntryID
}

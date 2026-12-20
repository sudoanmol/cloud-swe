import Foundation

/// Why a run failed, or why Pi is waiting to retry it.
nonisolated enum RunFailureCode: String, Hashable, Sendable, Codable, CaseIterable {
    case rateLimited = "rate_limited"
    case overloaded
    case contextOverflow = "context_overflow"
    case auth
    case billing
    /// The provider's policy check blocked the request; a retry may be blocked too.
    case refused
    case `internal`
    case unknown
}

/// The active conversation's run: the oldest running input, or the last admitted input's outcome when none is pending.
nonisolated enum RunState: Hashable, Sendable, Codable {
    case idle
    case running(RunID)
    /// Asked to stop; not stopped until `cancelled` arrives.
    case cancelling(RunID)
    case completed(RunID)
    case cancelled(RunID)
    /// Pi is waiting out a transient provider failure and will try again by itself.
    case retrying(Retrying)
    case failed(Failure)
    case uncertain(Uncertain)
    case unknown(UnknownVariant)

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
    }

    struct Uncertain: Hashable, Sendable, Codable {
        enum Cause: String, Hashable, Sendable, Codable, CaseIterable {
            case admission
            case command
        }

        let cause: Open<Cause>
        let runId: RunID
        let operationId: OperationID
        let reason: String

        init(cause: Open<Cause> = .known(.command), runId: RunID, operationId: OperationID, reason: String) {
            self.cause = cause
            self.runId = runId
            self.operationId = operationId
            self.reason = reason
        }
    }

    private enum CodingKeys: String, CodingKey { case kind, runId }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "idle": self = .idle
        case "running": self = .running(try container.decode(RunID.self, forKey: .runId))
        case "cancelling": self = .cancelling(try container.decode(RunID.self, forKey: .runId))
        case "completed": self = .completed(try container.decode(RunID.self, forKey: .runId))
        case "cancelled": self = .cancelled(try container.decode(RunID.self, forKey: .runId))
        case "retrying": self = .retrying(try Retrying(from: decoder))
        case "failed": self = .failed(try Failure(from: decoder))
        case "uncertain": self = .uncertain(try Uncertain(from: decoder))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        let (kind, runId): (String, RunID?)
        switch self {
        case .idle: (kind, runId) = ("idle", nil)
        case .running(let id): (kind, runId) = ("running", id)
        case .cancelling(let id): (kind, runId) = ("cancelling", id)
        case .completed(let id): (kind, runId) = ("completed", id)
        case .cancelled(let id): (kind, runId) = ("cancelled", id)
        case .retrying(let payload): try payload.encode(to: encoder); (kind, runId) = ("retrying", nil)
        case .failed(let payload): try payload.encode(to: encoder); (kind, runId) = ("failed", nil)
        case .uncertain(let payload): try payload.encode(to: encoder); (kind, runId) = ("uncertain", nil)
        case .unknown(let variant): return try variant.encode(to: encoder)
        }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind, forKey: .kind)
        try container.encodeIfPresent(runId, forKey: .runId)
    }
}

/// How a message joins the conversation. Closed, as a request sends it; responses read it through `Open`.
nonisolated enum MessageMode: String, Hashable, Sendable, Codable, CaseIterable {
    /// Refused with `session_busy` while a run is going (the server's default).
    case reject
    /// Delivered at Pi's next boundary, or starts a run when idle. A tap on Send during a run sends this way.
    case steer
    /// Runs as its own turn after the current one ends. The send button's hold menu sends it.
    case followUp
}

nonisolated enum ReceiptAction: String, Hashable, Sendable, Codable, CaseIterable {
    case submitMessage = "submit_message"
    case cancelRun = "cancel_run"
    case rewindConversation = "rewind_conversation"
}

/// `MessageText` and the compaction instructions' limits.
nonisolated enum MessageLimits {
    static let text = 64_000
    static let compactInstructions = 10_000
}

/// An admitted message or cancellation. Admission, not completion.
nonisolated struct OperationReceipt: Hashable, Sendable, Codable {
    let operationId: OperationID
    let sessionId: SessionID
    let conversationId: ConversationID
    let runId: RunID
    let action: Open<ReceiptAction>
    /// Always `accepted`.
    let status: String
    let acceptedAt: Date
}

/// A queued message a cancellation withdrew, to put back in the composer with its images.
nonisolated struct RestoredMessage: Hashable, Sendable, Codable, Identifiable {
    let operationId: OperationID
    let mode: Open<MessageMode>
    let text: String
    let attachments: [AttachmentID]

    var id: OperationID { operationId }
}

/// The answer to `POST …/cancel`, and to an operation lookup of a cancellation.
nonisolated struct CancelRunResponse: Hashable, Sendable, Codable {
    let operationId: OperationID
    let sessionId: SessionID
    let conversationId: ConversationID
    let runId: RunID
    /// Always `cancel_run`.
    let action: Open<ReceiptAction>
    let status: String
    let acceptedAt: Date
    let restoredMessages: [RestoredMessage]
}

/// The answer to `POST …/rewind`. `conversationId` is the new active conversation.
nonisolated struct RewindReceipt: Hashable, Sendable, Codable {
    let operationId: OperationID
    let sessionId: SessionID
    let conversationId: ConversationID
    /// Always `rewind_conversation`.
    let action: Open<ReceiptAction>
    let status: String
    let acceptedAt: Date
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

/// `POST …/c/:conversationId/compact`. Optional instructions steer what the summary keeps.
nonisolated struct CompactRequest: Hashable, Sendable, Encodable {
    var instructions: String?
}

/// `POST …/c/:conversationId/rewind`: `before` and every entry after it leave the conversation.
nonisolated struct RewindRequest: Hashable, Sendable, Codable {
    var operationId: OperationID
    var before: EntryID
}

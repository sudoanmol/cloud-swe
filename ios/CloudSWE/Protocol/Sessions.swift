import Foundation

/// The session limits a client shows or obeys.
nonisolated enum SessionLimits {
    /// `SESSION_TITLE_LIMIT`: a title is trimmed and at most this many characters.
    static let title = 80
    /// `SESSION_PREVIEW_LIMIT`: a list row's preview is at most this many characters.
    static let preview = 200
    /// `PENDING_INPUTS_LIMIT`: messages waiting for the model; one more is refused with `input_queue_full`.
    static let pendingInputs = 100
    /// `FOLLOW_UP_LIMIT`: questions, and secret requests, a session lists.
    static let followUps = 100
    /// Decided questions and secret requests kept after the open ones.
    static let decidedFollowUps = 20
    /// `ARCHIVE_RETENTION_DAYS`: an archived session is deleted this many days after `archivedAt`.
    static let archiveRetentionDays = 30
}

/// A session's sandbox, as the provider last reported it (cached up to 15 s; may lag one heartbeat).
nonisolated struct Workspace: Hashable, Sendable, Codable {
    enum State: String, Hashable, Sendable, Codable, CaseIterable {
        case starting, running, stopped, unreachable
        /// Gone for good; a message makes a new one.
        case deleted
    }

    let id: WorkspaceID
    let state: Open<State>
}

/// The model and effort the next model request uses.
nonisolated struct SessionModel: Hashable, Sendable, Codable {
    let provider: String
    /// A `ModelID` raw value, or one a newer server offers.
    let id: String
    let effort: Open<ThinkingEffort>
}

nonisolated enum CompactionReason: String, Hashable, Sendable, Codable, CaseIterable {
    case manual, threshold, overflow
}

/// Pi's compaction running now.
nonisolated struct CompactionState: Hashable, Sendable, Codable {
    let reason: Open<CompactionReason>
    let blocking: Bool
    let attempt: Int
    /// Set while backing off before the next attempt.
    let nextAttemptAt: Date?
}

/// The newest compaction failure, with a fixed safe message.
nonisolated struct CompactionFailure: Hashable, Sendable, Codable {
    let reason: Open<CompactionReason>
    let code: Open<RunFailureCode>
    let message: String
}

/// A message the session holds for the model, so every client can show it before it enters the transcript.
nonisolated struct PendingInput: Hashable, Sendable, Codable, Identifiable {
    enum Status: String, Hashable, Sendable, Codable, CaseIterable {
        case queued, running, parked
    }

    let operationId: OperationID
    let runId: RunID
    let mode: Open<MessageMode>
    let status: Open<Status>
    let text: String
    let attachments: [AttachmentID]
    let followUp: FollowUpOrigin?

    init(
        operationId: OperationID, runId: RunID, mode: Open<MessageMode>, status: Open<Status>, text: String,
        attachments: [AttachmentID], followUp: FollowUpOrigin? = nil
    ) {
        self.operationId = operationId
        self.runId = runId
        self.mode = mode
        self.status = status
        self.text = text
        self.attachments = attachments
        self.followUp = followUp
    }

    var id: RunID { runId }
}

/// A repository registered on the session. At most one is the base.
nonisolated struct Repo: Hashable, Sendable, Codable, Identifiable {
    let url: String
    /// Where it is cloned, relative to the workspace.
    let path: String
    let base: Bool

    var id: String { path }
}

/// Pi's tokens and cost summed over every conversation. Cost is US dollars at the catalog price: an estimate.
nonisolated struct SessionUsage: Hashable, Sendable, Codable {
    struct Cost: Hashable, Sendable, Codable {
        let input: Double
        let output: Double
        let cacheRead: Double
        let cacheWrite: Double
        let total: Double
    }

    let input: Int
    let output: Int
    let cacheRead: Int
    let cacheWrite: Int
    let totalTokens: Int
    let cost: Cost
}

/// A session. `run`, `compaction`, `compactionFailure`, `pending` and `todos` describe the active conversation.
nonisolated struct Session: Hashable, Sendable, Codable, Identifiable {
    let id: SessionID
    /// Null until the first user message is admitted.
    let title: String?
    /// Where messages go. It changes on rewind; the app then moves to the new conversation's routes and stream.
    let activeConversationId: ConversationID
    let model: SessionModel
    let workspace: Workspace
    /// The account environment whose secrets the sandbox gets; null is the empty default.
    let environment: String?
    let run: RunState
    let compaction: CompactionState?
    let compactionFailure: CompactionFailure?
    let pending: [PendingInput]
    let repos: [Repo]
    /// Open questions plus the most recent answered ones.
    let questions: [Question]
    /// Open secret requests plus the most recent decided ones.
    let secretRequests: [SecretRequest]
    let todos: [Todo]
    /// Running commands plus the most recently ended, newest first.
    let backgroundCommands: [BackgroundCommand]
    let usage: SessionUsage
    let archivedAt: Date?
    let createdAt: Date
    let updatedAt: Date
}

/// A row of the session list: enough to draw it and open the active conversation.
nonisolated struct SessionSummary: Hashable, Sendable, Codable, Identifiable {
    struct BaseRepo: Hashable, Sendable, Codable {
        let url: String
        /// `owner/repo` on GitHub, otherwise host and path.
        let name: String
    }

    let id: SessionID
    let title: String?
    /// The start of the newest message; null before the first one.
    let preview: String?
    let run: RunState
    /// Questions and secret requests waiting on the user.
    let openRequests: Int
    let activeConversationId: ConversationID
    let baseRepo: BaseRepo?
    let archivedAt: Date?
    let createdAt: Date
    let updatedAt: Date
}

/// `GET /v1/sessions`: newest `updatedAt` first.
nonisolated struct ListSessionsResponse: Hashable, Sendable, Codable {
    let sessions: [SessionSummary]
    let nextCursor: Cursor?
}

/// `POST /v1/sessions`: 201, or 200 for a retry of the same operation.
nonisolated struct CreateSessionResponse: Hashable, Sendable, Codable {
    let operationId: OperationID
    let session: Session
}

/// A repository to clone into a new session.
nonisolated struct InitialRepo: Hashable, Sendable, Codable {
    /// A plain https URL, such as `https://github.com/owner/repo`.
    var url: String
    var branch: String?
}

/// `POST /v1/sessions`. A retry must repeat the body exactly as first sent, defaults left out included.
nonisolated struct CreateSessionRequest: Hashable, Sendable, Codable {
    var operationId: OperationID
    /// A template from the server's allowlist; without one, the first.
    var template: String?
    var environment: String?
    var repo: InitialRepo?
    /// Without one, the server's configured model at `ThinkingEffort.default`.
    var model: ModelChoice?
}

/// `PATCH /v1/sessions/:sessionId`: a new title, a new model or effort, or both. At least one must be set.
nonisolated struct UpdateSessionRequest: Hashable, Sendable, Encodable {
    var title: String?
    var model: ModelChoice?
}

/// `GET /v1/sessions`: the main list, or with `archived` the archived sessions, most recently archived first.
nonisolated struct ListSessionsQuery: Hashable, Sendable {
    var cursor: Cursor?
    var limit: Int?
    var archived = false

    var queryItems: [URLQueryItem] {
        var items = PageQuery(cursor: cursor, limit: limit).queryItems
        if archived { items.append(URLQueryItem(name: "archived", value: "true")) }
        return items
    }
}

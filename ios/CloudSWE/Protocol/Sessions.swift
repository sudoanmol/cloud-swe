import Foundation

/// The session limits a client shows or obeys.
nonisolated enum SessionLimits {
    /// `SESSION_TITLE_LIMIT`: a title is trimmed and at most this many characters.
    static let title = 80
    /// `SESSION_PREVIEW_LIMIT`: a list row's preview is at most this many characters.
    static let preview = 200
    /// `PENDING_INPUTS_LIMIT`: messages waiting for the model; one more is refused with `input_queue_full`.
    static let pendingInputs = 100
    /// `ARCHIVE_RETENTION_DAYS`: an archived session is deleted this many days after `archivedAt`.
    static let archiveRetentionDays = 30
}

/// A session's sandbox, as the provider last reported it (cached up to 15 s; may lag one heartbeat).
nonisolated struct Workspace: Hashable, Sendable, Decodable {
    enum State: String, Hashable, Sendable, Decodable {
        case starting, running, stopped, unreachable
        /// It can't start yet, and the run waits in line for it. `wait` says why.
        case waiting
        /// Gone for good; a message makes a new one.
        case deleted
    }

    /// Why the sandbox can't start yet.
    struct Wait: Hashable, Sendable, Decodable {
        enum Shortage: String, Hashable, Sendable, Decodable {
            /// Our own sandbox server has no memory left.
            case memory
            /// Boat has no machine.
            case machine
            /// Boat allows no more starts for now.
            case starts
            /// Boat allows no more at once.
            case limit
            /// The sandboxes’ provider gives no answer.
            case answer
            /// This one got starts and didn’t come up.
            case sandbox
        }

        let `for`: Open<Shortage>
        let since: Date
        /// When the server asks again, if it knows.
        var nextTryAt: Date?
    }

    let id: WorkspaceID
    let state: Open<State>
    /// Only while it is `waiting`.
    var wait: Wait?

    /// What works in the sandbox can't have begun.
    var isOnItsWay: Bool { state.known == .starting || state.known == .waiting }
}

/// The model and effort the next model request uses.
nonisolated struct SessionModel: Hashable, Sendable, Decodable {
    let provider: String
    /// One the server lists in `GET /v1/models`, or listed when the chat was last changed.
    let id: String
    let effort: Open<ThinkingEffort>
}

/// The compaction running now. The app says only that there is one, so it reads none of its fields.
nonisolated struct CompactionState: Hashable, Sendable, Decodable {}

/// The newest compaction failure. The app says it in its own words, so it reads none of its fields.
nonisolated struct CompactionFailure: Hashable, Sendable, Decodable {}

/// A message the session holds for the model, so every client can show it before it enters the transcript.
nonisolated struct PendingInput: Hashable, Sendable, Decodable, Identifiable {
    enum Status: String, Hashable, Sendable, Decodable {
        case queued, running
    }

    let operationId: OperationID
    let runId: RunID
    let mode: Open<MessageMode>
    let status: Open<Status>
    var from: MessageFrom = .person
    let text: String
    let attachments: [AttachmentID]

    var id: RunID { runId }
}

/// A repository registered on the session. At most one is the base.
nonisolated struct Repo: Hashable, Sendable, Decodable, Identifiable {
    let url: String
    /// Where it is cloned, relative to the workspace.
    let path: String
    let base: Bool

    var id: String { path }
}

/// Tokens and cost summed over every conversation. Cost is US dollars at the catalog price: an estimate.
nonisolated struct SessionUsage: Hashable, Sendable, Decodable {
    struct Cost: Hashable, Sendable, Decodable {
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
nonisolated struct Session: Hashable, Sendable, Decodable, Identifiable {
    let id: SessionID
    /// Null until the first user message is admitted.
    var title: String?
    /// Where messages go. It changes on rewind; the app then moves to the new conversation's routes and stream.
    var activeConversationId: ConversationID
    var model: SessionModel
    var workspace: Workspace
    /// The account environment whose secrets the sandbox gets; null is the empty default.
    let environment: String?
    var run: RunState
    var compaction: CompactionState?
    let compactionFailure: CompactionFailure?
    var pending: [PendingInput]
    let repos: [Repo]
    /// Open questions plus the most recent answered ones.
    var questions: [Question]
    /// Open secret requests plus the most recent decided ones.
    var secretRequests: [SecretRequest]
    var todos: [Todo]
    /// Running commands plus the most recently ended, newest first.
    var backgroundCommands: [BackgroundCommand]
    let usage: SessionUsage
    var archivedAt: Date?
    let createdAt: Date
    var updatedAt: Date
}

/// A row of the session list: enough to draw it and open the active conversation.
nonisolated struct SessionSummary: Hashable, Sendable, Codable, Identifiable {
    struct BaseRepo: Hashable, Sendable, Codable {
        let url: String
        /// `owner/repo` on GitHub, otherwise host and path.
        let name: String
    }

    let id: SessionID
    var title: String?
    /// The start of the newest message; null before the first one.
    var preview: String?
    var run: RunState
    /// Questions and secret requests waiting on the user.
    var openRequests: Int
    var activeConversationId: ConversationID
    let baseRepo: BaseRepo?
    var archivedAt: Date?
    let createdAt: Date
    var updatedAt: Date
}

/// `GET /v1/sessions`: newest `updatedAt` first.
nonisolated struct ListSessionsResponse: Hashable, Sendable, Decodable {
    let sessions: [SessionSummary]
    let nextCursor: Cursor?
}

/// `POST /v1/sessions`: 201, or 200 for a retry of the same operation.
nonisolated struct CreateSessionResponse: Hashable, Sendable, Decodable {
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

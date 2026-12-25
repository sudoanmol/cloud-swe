#if DEBUG
import Foundation

nonisolated struct SampleAttachmentKey: Hashable, Sendable {
    let id: AttachmentID
    let original: Bool
}

/// Everything `SampleService` answers from, as plain protocol values. `SampleState()` is an empty account with a saved
/// Anthropic key; `SampleBoards.swift` holds the filled ones the sample screens show.
nonisolated struct SampleState: Sendable {
    /// The list rows, main and archived mixed. A row without a session in `sessions` gets a plain one when read.
    var summaries: [SessionSummary] = []
    var sessions: [SessionID: Session] = [:]
    /// Every committed entry of a conversation, oldest first. Snapshots and history pages are cut from these.
    var entries: [ConversationRef: [Entry]] = [:]
    /// A conversation's live layer; empty when missing.
    var live: [ConversationRef: LiveState] = [:]
    var environments: [EnvironmentView] = []
    /// Where each provider's key comes from. One left out has none.
    var modelKeys: [ModelProvider: ModelCredentialSource] = [.anthropic: .client]
    var account = Sample.account()
    /// What `GET /v1/repositories` answers, newest push first.
    var repositories = Sample.repositories
    /// The workspace's folders by path; `""` is the root. One tree serves every session.
    var directories: [String: DirectoryListing] = [:]
    /// File contents by path.
    var files: [String: FileContent] = [:]
    var changes: Changes?
    var refs: GitRefs?
    /// A background command's output from byte `offset`.
    var outputs: [BackgroundCommandID: BackgroundOutput] = [:]
    var attachments: [SampleAttachmentKey: AttachmentBytes] = [:]
    /// How much a page of the lists, search or history holds, and a snapshot. Nil is as much as the server's.
    var pageSize: Int?

    func credential(_ provider: ModelProvider) -> ModelCredentialStatus {
        Sample.credential(modelKeys[provider] ?? .noKey, for: provider)
    }

    func hasKey(for model: SessionModel) -> Bool {
        ModelProvider(rawValue: model.provider).map { credential($0).configured } ?? false
    }

    /// Adds a session with its list row and the active conversation's entries.
    mutating func add(_ session: Session, preview: String? = nil, entries: [Entry] = []) {
        let baseRepo = session.repos.first(where: \.base).map { base in
            SessionSummary.BaseRepo(url: base.url, name: Sample.repoName(base.url))
        }
        sessions[session.id] = session
        summaries.removeAll { $0.id == session.id }
        summaries.append(
            SessionSummary(
                id: session.id, title: session.title, preview: preview, run: session.run,
                openRequests: session.pendingRequests.count, activeConversationId: session.activeConversationId,
                baseRepo: baseRepo, archivedAt: session.archivedAt, createdAt: session.createdAt,
                updatedAt: session.updatedAt))
        if !entries.isEmpty {
            self.entries[ConversationRef(session: session.id, conversation: session.activeConversationId)] = entries
        }
    }

    /// The session with that ID. One known only by its row is made from it, with a question for each open request.
    func session(_ id: SessionID) throws(ServiceError) -> Session {
        if let session = sessions[id] { return session }
        let row = try require(summaries.first { $0.id == id }, else: .sessionNotFound)
        return Sample.session(
            id: row.id, title: row.title, activeConversationId: row.activeConversationId, run: row.run,
            repos: row.baseRepo.map { [Sample.repo(url: $0.url)] } ?? [],
            questions: (0..<row.openRequests).map { Sample.question(id: QuestionID("\(row.id.rawValue)-\($0)")) },
            archivedAt: row.archivedAt, createdAt: row.createdAt, updatedAt: row.updatedAt)
    }

    /// Keeps a changed session, and its row in step with it.
    mutating func store(_ session: Session) {
        sessions[session.id] = session
        if let index = summaries.firstIndex(where: { $0.id == session.id }) {
            summaries[index].update(from: session)
        }
    }
}

nonisolated extension Session {
    /// A copy with a few fields changed: `session.changing { $0.run = .idle }`.
    func changing(_ edit: (inout Session) -> Void) -> Session {
        var copy = self
        edit(&copy)
        return copy
    }
}

nonisolated extension ServiceError {
    /// The server's refusal for `code`, in its own words (`server/src/lib/errors.ts`) where a picture or a test reads
    /// them. The app acts on the code, never on the status.
    static func refusal(_ code: ApiErrorCode) -> ServiceError {
        let message =
            switch code {
            case .sandboxLimitReached:
                "You've reached your limit of 3 running sandboxes. Wait for one to stop, then try again."
            case .sandboxNoStarts:
                "Too few sandbox starts are left for now, and the last ones are kept for new messages. Try again later."
            case .sandboxDeleted:
                "This session's sandbox was deleted after a long time asleep. Send a message to start a new one."
            case .sandboxUnreachable: "We couldn't reach the sandbox service. Try again in a moment."
            case .sessionNotIdle:
                "This session is still working. Wait for it to finish, or cancel the run, then try again."
            case .modelUnavailable: "Add your API key in Settings, then try again."
            case .sessionNotFound: "That session doesn't exist. It may have been removed."
            case .secretRequestNotFound: "That secret request doesn't exist. It may have been removed."
            case .pathNotFound: "That file or folder isn't in the sandbox."
            case .internalError: "Something went wrong on our side. Try again in a moment."
            default: "The sample server refused this: \(code.rawValue)."
            }
        return .api(code: Open(code), message: message, status: 409)
    }
}
#endif

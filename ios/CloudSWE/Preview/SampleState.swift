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
    /// Caps every page of the lists, search, history and snapshots, so paging shows with a few rows.
    var pageSize: Int?
    /// How many entries a snapshot holds at most, as the server's does.
    var snapshotEntries = HistoryLimits.page
    /// The time mutations are stamped with.
    var now = Sample.now

    func credential(_ provider: ModelProvider) -> ModelCredentialStatus {
        Sample.credential(modelKeys[provider] ?? .noKey, for: provider)
    }

    func hasKey(for model: SessionModel) -> Bool {
        ModelProvider(rawValue: model.provider).map { credential($0).configured } ?? false
    }

    /// Adds a session with its list row and the active conversation's entries.
    mutating func add(
        _ session: Session, preview: String? = nil, repo: String? = nil, entries: [Entry] = []
    ) {
        let baseRepo = session.repos.first(where: \.base).map { base in
            SessionSummary.BaseRepo(url: base.url, name: repo ?? Sample.repoName(base.url))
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
        guard let row = summaries.first(where: { $0.id == id }) else { throw .refusal(.sessionNotFound) }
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
            summaries[index] = summaries[index].updated(from: session)
        }
    }
}

nonisolated extension ServiceError {
    /// The server's refusal for `code`, with its status and, for the codes `SampleService` and the sample states use,
    /// its message from `server/src/errors.ts`.
    static func refusal(_ code: ApiErrorCode) -> ServiceError {
        let (status, message): (Int, String) =
            switch code {
            case .invalidRequest: (400, "That request wasn't valid. Check it and try again.")
            case .invalidCursor: (400, "That page of results is no longer valid. Reload the list and try again.")
            case .unknownEnvironment:
                (400, "That environment doesn't exist. Create it or pick another one, then try again.")
            case .environmentNotFound: (404, "That environment doesn't exist. It may have been deleted.")
            case .environmentLimit:
                (409, "You have reached the limit for environments or their secrets. Remove one, then try again.")
            case .secretNameConflict:
                (409, "That name is already used by the other kind of secret in this environment. Pick another name.")
            case .networkSecretUnfit:
                (
                    400,
                    "That key is too long for a request header, or has characters one can't carry. Check that it's the whole key and nothing else."
                )
            case .networkSecretMissing:
                (
                    409,
                    "That key is no longer in the environment. Decline this request, and the agent can ask you for the key."
                )
            case .networkHostLimit:
                (
                    409,
                    "An environment's network secrets can cover \(EnvironmentLimits.hosts) hosts in all. Store the key that matters least as a variable instead, which the agent can read."
                )
            case .networkHeaderConflict:
                (
                    409,
                    "Another network secret already goes to that host in the same header. Replace that one, or store this key as a variable, which the agent can read."
                )
            case .sessionNotFound: (404, "That session doesn't exist. It may have been removed.")
            case .operationNotFound: (404, "We couldn't find that action. Check its ID and try again.")
            case .questionNotFound: (404, "That question doesn't exist. It may have been removed.")
            case .secretRequestNotFound: (404, "That secret request doesn't exist. It may have been removed.")
            case .conversationNotFound:
                (404, "That conversation doesn't exist in this session. Reload the session and try again.")
            case .conversationNotActive:
                (409, "This session has moved on to another conversation. Reload the session and continue there.")
            case .entryNotFound: (404, "That point in the conversation wasn't found. Reload the conversation and try again.")
            case .attachmentNotFound: (404, "We couldn't find that image. Upload it again, then send your message.")
            case .attachmentTooLarge: (413, "That image is too large. Shrink it and try again.")
            case .pathNotFound: (404, "That file or folder isn't in the sandbox.")
            case .repoNotFound: (404, "That repository isn't in this session. Pick one of its repositories.")
            case .refNotFound: (404, "That branch or commit isn't in the repository. Pick another one to compare with.")
            case .backgroundCommandNotFound:
                (404, "That background command doesn't exist. It may have ended long ago and been removed.")
            case .operationConflict: (409, "That action ID was already used for something different. Start the action again.")
            case .runNotActive: (409, "That work already finished or isn't running, so there is nothing to cancel.")
            case .compactionRunning: (409, "This session is already compacting. Wait for it to finish.")
            case .sessionBusy: (409, "This session is still working. Wait for it to finish, or send your message as a follow-up.")
            case .sessionNotIdle: (409, "This session is still working. Wait for it to finish, or cancel the run, then try again.")
            case .inputQueueFull:
                (409, "Too many messages are waiting in this session. Wait for some to finish, then try again.")
            case .sandboxLimitReached:
                (409, "You've reached your limit of 3 running sandboxes. Wait for one to stop, then try again.")
            case .sandboxDeleted:
                (409, "This session's sandbox was deleted after a long time asleep. Send a message to start a new one.")
            case .sandboxUnreachable: (503, "We couldn't reach the sandbox service. Try again in a moment.")
            case .modelUnavailable: (503, "Add your API key in Settings, then try again.")
            default: (500, "Something went wrong on our side. Try again in a moment.")
            }
        return .api(code: Open(code), message: message, status: status)
    }
}
#endif

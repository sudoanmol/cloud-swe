import Foundation

@testable import CloudSWE

/// Records every call an `Outbox` makes, including the exact JSON bytes each request encodes to, and runs scripted
/// handlers for each mutation. Every route the outbox does not call traps with `fatalError`.
actor OutboxTestService: CloudService {
    struct RecordedUpload: Hashable, Sendable {
        let id: AttachmentID
        let session: SessionID
        let data: Data
        let mediaType: ImageMediaType
        let original: Bool
    }

    enum Call: Hashable, Sendable {
        case createSession(operationId: OperationID, body: Data)
        case submitMessage(operationId: OperationID, conversation: ConversationRef, body: Data)
        case cancelRun(operationId: OperationID, conversation: ConversationRef, body: Data)
        case rewind(operationId: OperationID, conversation: ConversationRef, body: Data)
        case uploadAttachment(RecordedUpload)
    }

    typealias CreateHandler = @Sendable (CreateSessionRequest, Int) async throws -> CreateSessionResponse
    typealias SubmitHandler = @Sendable (SubmitMessageRequest, ConversationRef, Int) async throws -> OperationReceipt
    typealias CancelHandler = @Sendable (CancelRunRequest, ConversationRef, Int) async throws -> CancelRunResponse
    typealias RewindHandler = @Sendable (RewindRequest, ConversationRef, Int) async throws -> RewindReceipt
    typealias UploadHandler = @Sendable (RecordedUpload, Int) async throws -> Attachment

    private(set) var calls: [Call] = []
    private var createAttempts = 0
    private var submitAttempts = 0
    private var cancelAttempts = 0
    private var rewindAttempts = 0
    private var uploadAttempts = 0

    private var onCreate: CreateHandler
    private var onSubmit: SubmitHandler
    private var onCancel: CancelHandler
    private var onRewind: RewindHandler
    private var onUpload: UploadHandler

    init(
        onCreate: @escaping CreateHandler = { request, _ in OutboxTestService.sampleCreateResponse(for: request.operationId) },
        onSubmit: @escaping SubmitHandler = { request, conversation, _ in OutboxTestService.sampleReceipt(for: request.operationId, in: conversation) },
        onCancel: @escaping CancelHandler = { request, conversation, _ in OutboxTestService.sampleCancelResponse(for: request, in: conversation) },
        onRewind: @escaping RewindHandler = { request, conversation, _ in OutboxTestService.sampleRewindReceipt(for: request.operationId, in: conversation) },
        onUpload: @escaping UploadHandler = { upload, _ in Attachment(id: upload.id, mediaType: .known(upload.mediaType), bytes: upload.data.count) }
    ) {
        self.onCreate = onCreate
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        self.onRewind = onRewind
        self.onUpload = onUpload
    }

    func setSubmitHandler(_ handler: @escaping SubmitHandler) { onSubmit = handler }
    func setCreateHandler(_ handler: @escaping CreateHandler) { onCreate = handler }
    func setCancelHandler(_ handler: @escaping CancelHandler) { onCancel = handler }
    func setRewindHandler(_ handler: @escaping RewindHandler) { onRewind = handler }
    func setUploadHandler(_ handler: @escaping UploadHandler) { onUpload = handler }

    // MARK: - Outbox mutations

    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        let body = try JSONEncoder.cloudSWE.encode(request)
        createAttempts += 1
        let attempt = createAttempts
        calls.append(.createSession(operationId: request.operationId, body: body))
        return try await onCreate(request, attempt)
    }

    func submitMessage(_ request: SubmitMessageRequest, to conversation: ConversationRef) async throws -> OperationReceipt {
        let body = try JSONEncoder.cloudSWE.encode(request)
        submitAttempts += 1
        let attempt = submitAttempts
        calls.append(.submitMessage(operationId: request.operationId, conversation: conversation, body: body))
        return try await onSubmit(request, conversation, attempt)
    }

    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        let body = try JSONEncoder.cloudSWE.encode(request)
        cancelAttempts += 1
        let attempt = cancelAttempts
        calls.append(.cancelRun(operationId: request.operationId, conversation: conversation, body: body))
        return try await onCancel(request, conversation, attempt)
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        let body = try JSONEncoder.cloudSWE.encode(request)
        rewindAttempts += 1
        let attempt = rewindAttempts
        calls.append(.rewind(operationId: request.operationId, conversation: conversation, body: body))
        return try await onRewind(request, conversation, attempt)
    }

    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment {
        let upload = RecordedUpload(id: id, session: session, data: data, mediaType: mediaType, original: original)
        uploadAttempts += 1
        let attempt = uploadAttempts
        calls.append(.uploadAttachment(upload))
        return try await onUpload(upload, attempt)
    }

    // MARK: - Sample answers

    static func sampleSession(id: SessionID = SessionID("11111111-1111-4111-8111-111111111111")) -> Session {
        let now = Date(timeIntervalSince1970: 1_760_000_000)
        return Session(
            id: id,
            title: nil,
            activeConversationId: ConversationID("1"),
            model: SessionModel(provider: "anthropic", id: ModelID.sonnet.rawValue, effort: .known(.medium)),
            workspace: Workspace(id: WorkspaceID("22222222-2222-4222-8222-222222222222"), state: .known(.running)),
            environment: nil,
            run: .idle,
            compaction: nil,
            compactionFailure: nil,
            pending: [],
            repos: [],
            questions: [],
            secretRequests: [],
            todos: [],
            backgroundCommands: [],
            usage: SessionUsage(
                input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: SessionUsage.Cost(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0)
            ),
            archivedAt: nil,
            createdAt: now,
            updatedAt: now
        )
    }

    static func sampleCreateResponse(for operationId: OperationID) -> CreateSessionResponse {
        CreateSessionResponse(operationId: operationId, session: sampleSession())
    }

    static func sampleReceipt(
        for operationId: OperationID,
        in conversation: ConversationRef,
        runId: RunID = RunID("33333333-3333-4333-8333-333333333333")
    ) -> OperationReceipt {
        OperationReceipt(
            operationId: operationId,
            sessionId: conversation.session,
            conversationId: conversation.conversation,
            runId: runId,
            action: .known(.submitMessage),
            status: "accepted",
            acceptedAt: Date(timeIntervalSince1970: 1_760_000_000)
        )
    }

    static func sampleCancelResponse(
        for request: CancelRunRequest,
        in conversation: ConversationRef,
        restoredMessages: [RestoredMessage] = []
    ) -> CancelRunResponse {
        CancelRunResponse(
            operationId: request.operationId,
            sessionId: conversation.session,
            conversationId: conversation.conversation,
            runId: request.runId,
            action: .known(.cancelRun),
            status: "accepted",
            acceptedAt: Date(timeIntervalSince1970: 1_760_000_000),
            restoredMessages: restoredMessages
        )
    }

    static func sampleRewindReceipt(
        for operationId: OperationID,
        in conversation: ConversationRef,
        newConversation: ConversationID = ConversationID("2")
    ) -> RewindReceipt {
        RewindReceipt(
            operationId: operationId,
            sessionId: conversation.session,
            conversationId: newConversation,
            action: .known(.rewindConversation),
            status: "accepted",
            acceptedAt: Date(timeIntervalSince1970: 1_760_000_000)
        )
    }

    // MARK: - Unused routes (must not be called by Outbox)

    func snapshot(of conversation: ConversationRef) async throws -> Snapshot { fatalError("Unused in Outbox") }
    func history(of conversation: ConversationRef, _ query: PageQuery) async throws -> HistoryResponse { fatalError("Unused in Outbox") }
    nonisolated func events(of conversation: ConversationRef, resume: StreamResume) -> AsyncThrowingStream<StreamMessage, any Error> { fatalError("Unused in Outbox") }
    func sessions(_ query: ListSessionsQuery) async throws -> ListSessionsResponse { fatalError("Unused in Outbox") }
    func searchSessions(_ query: SearchSessionsQuery) async throws -> SearchSessionsResponse { fatalError("Unused in Outbox") }
    func session(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session { fatalError("Unused in Outbox") }
    func archiveSession(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func unarchiveSession(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func operation(_ id: OperationID, in session: SessionID) async throws -> OperationLookup { fatalError("Unused in Outbox") }
    func compact(_ request: CompactRequest, in conversation: ConversationRef) async throws { fatalError("Unused in Outbox") }
    func answerQuestion(_ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest) async throws -> Question { fatalError("Unused in Outbox") }
    func answerSecretRequest(_ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest) async throws -> SecretRequest { fatalError("Unused in Outbox") }
    func backgroundOutput(of command: BackgroundCommandID, in session: SessionID, _ query: BackgroundOutputQuery) async throws -> BackgroundOutput { fatalError("Unused in Outbox") }
    func stopBackgroundCommand(_ command: BackgroundCommandID, in session: SessionID) async throws -> BackgroundCommand { fatalError("Unused in Outbox") }
    func files(in session: SessionID, _ query: FilePathQuery) async throws -> DirectoryListing { fatalError("Unused in Outbox") }
    func searchFiles(in session: SessionID, _ query: FileSearchQuery) async throws -> FileSearchResult { fatalError("Unused in Outbox") }
    func fileContent(in session: SessionID, _ query: FilePathQuery) async throws -> FileContent { fatalError("Unused in Outbox") }
    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes { fatalError("Unused in Outbox") }
    func gitRefs(in session: SessionID, _ query: RefsQuery) async throws -> GitRefs { fatalError("Unused in Outbox") }
    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes { fatalError("Unused in Outbox") }
    func environments() async throws -> ListEnvironmentsResponse { fatalError("Unused in Outbox") }
    func putEnvironment(_ name: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteEnvironment(_ name: String) async throws { fatalError("Unused in Outbox") }
    func setVariable(_ key: String, in environment: String, _ request: SetVariableRequest) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func setNetworkSecret(_ key: String, in environment: String, _ request: SetNetworkSecretRequest) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func account() async throws -> AccountResponse { fatalError("Unused in Outbox") }
    func repositories() async throws -> ListRepositoriesResponse { fatalError("Unused in Outbox") }
    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
    func setModelCredential(_ provider: ModelProvider, _ request: SetModelCredentialRequest) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
}

/// Deterministic zero-time sleeper for tests; can also pause on a gate when a test wants to interrupt mid-backoff.
actor TestSleeper {
    private(set) var delays: [Duration] = []
    private var hook: (@Sendable (Duration, Int) async throws -> Void)?

    func setHook(_ hook: (@Sendable (Duration, Int) async throws -> Void)?) {
        self.hook = hook
    }

    func sleep(_ duration: Duration) async throws {
        delays.append(duration)
        let count = delays.count
        if let hook {
            try await hook(duration, count)
        }
    }
}

/// One-shot async gate so tests can order events without real-time sleeps.
actor AsyncGate {
    private var entered = false
    private var released = false
    private var entryWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, any Error>] = []

    /// Called by the worker; suspends until `release()` is called (or the worker's task is cancelled).
    func wait() async throws {
        entered = true
        for waiter in entryWaiters { waiter.resume() }
        entryWaiters.removeAll()
        if released { return }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                if released {
                    continuation.resume()
                    return
                }
                releaseWaiters.append(continuation)
            }
        } onCancel: {
            Task { await self.cancelAllReleaseWaiters() }
        }
    }

    /// Called by the test to wait until the worker reached `wait()`.
    func waitUntilEntered() async {
        if entered { return }
        await withCheckedContinuation { continuation in
            if entered {
                continuation.resume()
            } else {
                entryWaiters.append(continuation)
            }
        }
    }

    func release() {
        released = true
        for waiter in releaseWaiters { waiter.resume() }
        releaseWaiters.removeAll()
    }

    private func cancelAllReleaseWaiters() {
        for waiter in releaseWaiters { waiter.resume(throwing: CancellationError()) }
        releaseWaiters.removeAll()
    }
}

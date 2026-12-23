import Foundation

@testable import CloudSWE

/// Records every call an `Outbox` makes, and runs a scripted handler for each. A handler is also told how many calls of
/// its kind there have been, its own included. Every route the outbox does not call traps with `fatalError`.
actor OutboxTestService: CloudService {
    struct RecordedUpload: Hashable, Sendable {
        let id: AttachmentID
        let session: SessionID
        let data: Data
        let mediaType: ImageMediaType
        let original: Bool
    }

    /// Two equal requests are also the same bytes on the wire: `RequestEncodingTests` holds the encoder to that.
    enum Call: Hashable, Sendable {
        case createSession(CreateSessionRequest)
        case submitMessage(SubmitMessageRequest, to: ConversationRef)
        case cancelRun(CancelRunRequest, in: ConversationRef)
        case rewind(RewindRequest, in: ConversationRef)
        case uploadAttachment(RecordedUpload)

        static func upload(
            _ id: AttachmentID, _ file: OutboxImageFile, original: Bool = false,
            in session: SessionID = ConversationRef.testChat.session
        ) -> Call {
            .uploadAttachment(RecordedUpload(
                id: id, session: session, data: file.data, mediaType: file.mediaType, original: original))
        }
    }

    typealias CreateHandler = @Sendable (CreateSessionRequest, Int) async throws -> CreateSessionResponse
    typealias SubmitHandler = @Sendable (SubmitMessageRequest, ConversationRef, Int) async throws -> OperationReceipt
    typealias CancelHandler = @Sendable (CancelRunRequest, ConversationRef, Int) async throws -> CancelRunResponse
    typealias RewindHandler = @Sendable (RewindRequest, ConversationRef, Int) async throws -> RewindReceipt
    typealias UploadHandler = @Sendable (RecordedUpload, Int) async throws -> Attachment

    private(set) var calls: [Call] = []

    private let onCreate: CreateHandler
    private let onSubmit: SubmitHandler
    private let onCancel: CancelHandler
    private let onRewind: RewindHandler
    private let onUpload: UploadHandler

    init(
        onCreate: @escaping CreateHandler = { request, _ in OutboxTestService.created(by: request) },
        onSubmit: @escaping SubmitHandler = { request, chat, _ in OutboxTestService.receipt(for: request, in: chat) },
        onCancel: @escaping CancelHandler = { request, chat, _ in OutboxTestService.answer(to: request, in: chat) },
        onRewind: @escaping RewindHandler = { request, _, _ in OutboxTestService.receipt(for: request) },
        onUpload: @escaping UploadHandler = { upload, _ in OutboxTestService.stored(upload) }
    ) {
        self.onCreate = onCreate
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        self.onRewind = onRewind
        self.onUpload = onUpload
    }

    /// Answers a message once the test releases the gate.
    init(holdingMessagesAt gate: SampleGate) {
        self.init(onSubmit: { request, conversation, _ in
            try await gate.pass()
            return Self.receipt(for: request, in: conversation)
        })
    }

    // MARK: - Outbox mutations

    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        calls.append(.createSession(request))
        let attempt = calls.count { if case .createSession = $0 { true } else { false } }
        return try await onCreate(request, attempt)
    }

    func submitMessage(_ request: SubmitMessageRequest, to conversation: ConversationRef) async throws -> OperationReceipt {
        calls.append(.submitMessage(request, to: conversation))
        let attempt = calls.count { if case .submitMessage = $0 { true } else { false } }
        return try await onSubmit(request, conversation, attempt)
    }

    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        calls.append(.cancelRun(request, in: conversation))
        let attempt = calls.count { if case .cancelRun = $0 { true } else { false } }
        return try await onCancel(request, conversation, attempt)
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        calls.append(.rewind(request, in: conversation))
        let attempt = calls.count { if case .rewind = $0 { true } else { false } }
        return try await onRewind(request, conversation, attempt)
    }

    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment {
        let upload = RecordedUpload(id: id, session: session, data: data, mediaType: mediaType, original: original)
        calls.append(.uploadAttachment(upload))
        let attempt = calls.count { if case .uploadAttachment = $0 { true } else { false } }
        return try await onUpload(upload, attempt)
    }

    // MARK: - Sample answers

    /// The chat every creation makes.
    static let session = Sample.session(id: "11111111-1111-4111-8111-111111111111", title: nil)
    static let conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)

    static func created(by request: CreateSessionRequest) -> CreateSessionResponse {
        CreateSessionResponse(operationId: request.operationId, session: session)
    }

    static func receipt(for request: SubmitMessageRequest, in conversation: ConversationRef) -> OperationReceipt {
        OperationReceipt(
            operationId: request.operationId, conversationId: conversation.conversation,
            runId: RunID("33333333-3333-4333-8333-333333333333"), status: "accepted")
    }

    static func answer(
        to request: CancelRunRequest, in conversation: ConversationRef, restoring messages: [RestoredMessage] = []
    ) -> CancelRunResponse {
        CancelRunResponse(
            operationId: request.operationId, conversationId: conversation.conversation, runId: request.runId,
            status: "accepted", restoredMessages: messages)
    }

    /// Conversation 2, whichever was rewound.
    static func receipt(for request: RewindRequest) -> RewindReceipt {
        RewindReceipt(operationId: request.operationId, conversationId: ConversationID("2"), status: "accepted")
    }

    static func stored(_ upload: RecordedUpload) -> Attachment {
        Attachment(id: upload.id, mediaType: .known(upload.mediaType), bytes: upload.data.count)
    }

    // MARK: - Unused routes (must not be called by Outbox)

    func history(of conversation: ConversationRef, before cursor: Cursor) async throws -> HistoryResponse { fatalError("Unused in Outbox") }
    nonisolated func events(of conversation: ConversationRef, resume: StreamResume) -> AsyncThrowingStream<StreamMessage, any Error> { fatalError("Unused in Outbox") }
    func sessions(archived: Bool, after cursor: Cursor?) async throws -> ListSessionsResponse { fatalError("Unused in Outbox") }
    func searchSessions(_ query: String, after cursor: Cursor?) async throws -> SearchSessionsResponse { fatalError("Unused in Outbox") }
    func session(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session { fatalError("Unused in Outbox") }
    func archiveSession(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func unarchiveSession(_ id: SessionID) async throws -> Session { fatalError("Unused in Outbox") }
    func compact(_ conversation: ConversationRef) async throws { fatalError("Unused in Outbox") }
    func answerQuestion(_ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest) async throws -> Question { fatalError("Unused in Outbox") }
    func answerSecretRequest(_ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest) async throws -> SecretRequest { fatalError("Unused in Outbox") }
    func backgroundOutput(of command: BackgroundCommandID, in session: SessionID, from offset: Int) async throws -> BackgroundOutput { fatalError("Unused in Outbox") }
    func stopBackgroundCommand(_ command: BackgroundCommandID, in session: SessionID) async throws -> BackgroundCommand { fatalError("Unused in Outbox") }
    func files(in session: SessionID, path: String) async throws -> DirectoryListing { fatalError("Unused in Outbox") }
    func searchFiles(in session: SessionID, for query: String) async throws -> FileSearchResult { fatalError("Unused in Outbox") }
    func fileContent(in session: SessionID, path: String) async throws -> FileContent { fatalError("Unused in Outbox") }
    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes { fatalError("Unused in Outbox") }
    func gitRefs(in session: SessionID, repo: String?) async throws -> GitRefs { fatalError("Unused in Outbox") }
    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes { fatalError("Unused in Outbox") }
    func environments() async throws -> ListEnvironmentsResponse { fatalError("Unused in Outbox") }
    func putEnvironment(_ name: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteEnvironment(_ name: String) async throws { fatalError("Unused in Outbox") }
    func setVariable(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func setNetworkSecret(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView { fatalError("Unused in Outbox") }
    func account() async throws -> AccountResponse { fatalError("Unused in Outbox") }
    func repositories() async throws -> ListRepositoriesResponse { fatalError("Unused in Outbox") }
    func models() async throws -> ListModelsResponse { fatalError("Unused in Outbox") }
    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
    func setModelCredential(_ provider: ModelProvider, to key: String) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus { fatalError("Unused in Outbox") }
}

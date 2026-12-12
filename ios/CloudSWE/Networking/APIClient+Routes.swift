import Foundation

/// Every route but the event stream, in the order `CloudService` lists them.
nonisolated extension APIClient {
    private static func sessionPath(_ id: SessionID, _ rest: String...) -> [String] {
        ["v1", "sessions", id.rawValue] + rest
    }

    private static func conversationPath(_ ref: ConversationRef, _ rest: String...) -> [String] {
        ["v1", "sessions", ref.session.rawValue, "conversations", ref.conversation.rawValue] + rest
    }

    private static func environmentPath(_ name: String, _ rest: String...) -> [String] {
        ["v1", "environments", name] + rest
    }

    // MARK: Sessions

    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        try await send(Call(.post, ["v1", "sessions"], json: request))
    }

    func sessions(_ query: ListSessionsQuery) async throws -> ListSessionsResponse {
        try await send(Call(.get, ["v1", "sessions"], query: query.queryItems))
    }

    func searchSessions(_ query: SearchSessionsQuery) async throws -> SearchSessionsResponse {
        try await send(Call(.get, ["v1", "sessions", "search"], query: query.queryItems))
    }

    func session(_ id: SessionID) async throws -> Session {
        try await send(Call(.get, Self.sessionPath(id)))
    }

    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session {
        try await send(Call(.patch, Self.sessionPath(id), json: request))
    }

    func archiveSession(_ id: SessionID) async throws -> Session {
        try await send(Call(.post, Self.sessionPath(id, "archive")))
    }

    func unarchiveSession(_ id: SessionID) async throws -> Session {
        try await send(Call(.post, Self.sessionPath(id, "unarchive")))
    }

    /// The receipt is a message's or a cancellation's; its `action` says which.
    func operation(_ id: OperationID, in session: SessionID) async throws -> OperationLookup {
        let answer = try await answer(Call(.get, Self.sessionPath(session, "operations", id.rawValue)))
        switch try Self.decode(ReceiptKind.self, answer.data, status: answer.status).action {
        case .known(.submitMessage): return .message(try Self.decode(OperationReceipt.self, answer.data, status: answer.status))
        case .known(.cancelRun): return .cancel(try Self.decode(CancelRunResponse.self, answer.data, status: answer.status))
        default: throw ServiceError.badAnswer(status: answer.status)
        }
    }

    // MARK: One conversation

    func submitMessage(_ request: SubmitMessageRequest, to conversation: ConversationRef) async throws -> OperationReceipt {
        try await send(Call(.post, Self.conversationPath(conversation, "messages"), json: request))
    }

    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        try await send(Call(.post, Self.conversationPath(conversation, "cancel"), json: request))
    }

    func compact(_ request: CompactRequest, in conversation: ConversationRef) async throws {
        _ = try await answer(Call(.post, Self.conversationPath(conversation, "compact"), json: request))
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        try await send(Call(.post, Self.conversationPath(conversation, "rewind"), json: request))
    }

    func snapshot(of conversation: ConversationRef) async throws -> Snapshot {
        try await send(Call(.get, Self.conversationPath(conversation, "snapshot")))
    }

    func history(of conversation: ConversationRef, _ query: PageQuery) async throws -> HistoryResponse {
        try await send(Call(.get, Self.conversationPath(conversation, "history"), query: query.queryItems))
    }

    // MARK: Requests from the agent

    func answerQuestion(_ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest) async throws -> Question {
        try await send(Call(.post, Self.sessionPath(session, "questions", id.rawValue), json: request))
    }

    func answerSecretRequest(
        _ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest
    ) async throws -> SecretRequest {
        try await send(Call(.post, Self.sessionPath(session, "secret-requests", id.rawValue), json: request))
    }

    // MARK: Background commands

    func backgroundOutput(
        of command: BackgroundCommandID, in session: SessionID, _ query: BackgroundOutputQuery
    ) async throws -> BackgroundOutput {
        let path = Self.sessionPath(session, "background-commands", command.rawValue, "output")
        return try await send(Call(.get, path, query: query.queryItems))
    }

    func stopBackgroundCommand(_ command: BackgroundCommandID, in session: SessionID) async throws -> BackgroundCommand {
        try await send(Call(.post, Self.sessionPath(session, "background-commands", command.rawValue, "stop")))
    }

    // MARK: Files and changes

    func files(in session: SessionID, _ query: FilePathQuery) async throws -> DirectoryListing {
        try await send(Call(.get, Self.sessionPath(session, "files"), query: query.queryItems))
    }

    func searchFiles(in session: SessionID, _ query: FileSearchQuery) async throws -> FileSearchResult {
        try await send(Call(.get, Self.sessionPath(session, "files", "search"), query: query.queryItems))
    }

    func fileContent(in session: SessionID, _ query: FilePathQuery) async throws -> FileContent {
        try await send(Call(.get, Self.sessionPath(session, "files", "content"), query: query.queryItems))
    }

    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes {
        try await send(Call(.get, Self.sessionPath(session, "changes"), query: query.queryItems))
    }

    func gitRefs(in session: SessionID, _ query: RefsQuery) async throws -> GitRefs {
        try await send(Call(.get, Self.sessionPath(session, "changes", "refs"), query: query.queryItems))
    }

    // MARK: Images

    private static func attachmentPath(_ id: AttachmentID, in session: SessionID, original: Bool) -> [String] {
        sessionPath(session, "attachments", id.rawValue) + (original ? ["original"] : [])
    }

    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment {
        var call = Call(.put, Self.attachmentPath(id, in: session, original: original))
        call.body = data
        call.contentType = mediaType.rawValue
        return try await send(call)
    }

    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes {
        let answer = try await answer(Call(.get, Self.attachmentPath(id, in: session, original: original)))
        guard let mediaType = answer.response.value(forHTTPHeaderField: "Content-Type") else {
            throw ServiceError.badAnswer(status: answer.status)
        }
        return AttachmentBytes(data: answer.data, mediaType: mediaType)
    }

    // MARK: Environments

    func environments() async throws -> ListEnvironmentsResponse {
        try await send(Call(.get, ["v1", "environments"]))
    }

    func putEnvironment(_ name: String) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(name), json: PutEnvironmentRequest()))
    }

    func deleteEnvironment(_ name: String) async throws {
        _ = try await answer(Call(.delete, Self.environmentPath(name)))
    }

    func setVariable(_ key: String, in environment: String, _ request: SetVariableRequest) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(environment, "variables", key), json: request))
    }

    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await send(Call(.delete, Self.environmentPath(environment, "variables", key)))
    }

    func setNetworkSecret(
        _ key: String, in environment: String, _ request: SetNetworkSecretRequest
    ) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(environment, "network-secrets", key), json: request))
    }

    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await send(Call(.delete, Self.environmentPath(environment, "network-secrets", key)))
    }

    // MARK: The account and its repositories

    func account() async throws -> AccountResponse {
        try await send(Call(.get, ["v1", "account"]))
    }

    func repositories() async throws -> ListRepositoriesResponse {
        try await send(Call(.get, ["v1", "repositories"]))
    }

    // MARK: The model key

    private static func credentialPath(_ provider: ModelProvider) -> [String] {
        ["v1", "credentials", "models", provider.rawValue]
    }

    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await send(Call(.get, Self.credentialPath(provider)))
    }

    func setModelCredential(_ provider: ModelProvider, _ request: SetModelCredentialRequest) async throws -> ModelCredentialStatus {
        try await send(Call(.put, Self.credentialPath(provider), json: request))
    }

    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await send(Call(.delete, Self.credentialPath(provider)))
    }

    // MARK: Sign-in

    /// `POST /v1/auth/exchange`: the code from the sign-in redirect and its verifier, for the token. Sent without one.
    func exchangeSignInCode(_ request: ExchangeSignInCodeRequest) async throws -> AuthToken {
        var call = Call(.post, ["v1", "auth", "exchange"], json: request)
        call.authorized = false
        return try await send(call)
    }
}

/// Just the `action` of a receipt, to know which receipt type to read.
private nonisolated struct ReceiptKind: Decodable {
    let action: Open<ReceiptAction>
}

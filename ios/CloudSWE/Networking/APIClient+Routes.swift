import Foundation

/// Every route but the event stream, in the order `CloudService` lists them.
nonisolated extension APIClient {
    private static func sessionPath(_ id: SessionID, _ rest: String...) -> [String] {
        ["v1", "sessions", id.rawValue] + rest
    }

    static func conversationPath(_ ref: ConversationRef, _ rest: String...) -> [String] {
        ["v1", "sessions", ref.session.rawValue, "conversations", ref.conversation.rawValue] + rest
    }

    private static func environmentPath(_ name: String, _ rest: String...) -> [String] {
        ["v1", "environments", name] + rest
    }

    // MARK: Sessions

    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        try await send(Call(.post, ["v1", "sessions"], json: request))
    }

    func sessions(archived: Bool, after cursor: Cursor?) async throws -> ListSessionsResponse {
        let query: KeyValuePairs = ["cursor": cursor?.rawValue, "archived": archived ? "true" : nil]
        return try await send(Call(.get, ["v1", "sessions"], query: query))
    }

    func searchSessions(_ query: String, after cursor: Cursor?) async throws -> SearchSessionsResponse {
        try await send(Call(.get, ["v1", "sessions", "search"], query: ["query": query, "cursor": cursor?.rawValue]))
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

    // MARK: One conversation

    func submitMessage(_ request: SubmitMessageRequest, to conversation: ConversationRef) async throws -> OperationReceipt {
        try await send(Call(.post, Self.conversationPath(conversation, "messages"), json: request))
    }

    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        try await send(Call(.post, Self.conversationPath(conversation, "cancel"), json: request))
    }

    func compact(_ conversation: ConversationRef) async throws {
        _ = try await answer(Call(.post, Self.conversationPath(conversation, "compact"), json: [String: String]()))
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        try await send(Call(.post, Self.conversationPath(conversation, "rewind"), json: request))
    }

    func history(of conversation: ConversationRef, before cursor: Cursor) async throws -> HistoryResponse {
        let path = Self.conversationPath(conversation, "history")
        return try await send(Call(.get, path, query: ["cursor": cursor.rawValue, "limit": "\(HistoryLimits.page)"]))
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
        of command: BackgroundCommandID, in session: SessionID, from offset: Int
    ) async throws -> BackgroundOutput {
        let path = Self.sessionPath(session, "background-commands", command.rawValue, "output")
        return try await send(Call(.get, path, query: ["offset": "\(offset)"]))
    }

    func stopBackgroundCommand(_ command: BackgroundCommandID, in session: SessionID) async throws -> BackgroundCommand {
        try await send(Call(.post, Self.sessionPath(session, "background-commands", command.rawValue, "stop")))
    }

    // MARK: Files and changes

    func files(in session: SessionID, path: String) async throws -> DirectoryListing {
        try await send(Call(.get, Self.sessionPath(session, "files"), query: ["path": path.isEmpty ? nil : path]))
    }

    func searchFiles(in session: SessionID, for query: String) async throws -> FileSearchResult {
        try await send(Call(.get, Self.sessionPath(session, "files", "search"), query: ["query": query]))
    }

    func fileContent(in session: SessionID, path: String) async throws -> FileContent {
        try await send(Call(.get, Self.sessionPath(session, "files", "content"), query: ["path": path]))
    }

    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes {
        try await send(Call(.get, Self.sessionPath(session, "changes"), query: query.parameters))
    }

    func gitRefs(in session: SessionID, repo: String?) async throws -> GitRefs {
        try await send(Call(.get, Self.sessionPath(session, "changes", "refs"), query: ["repo": repo]))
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
        let (data, response) = try await answer(Call(.get, Self.attachmentPath(id, in: session, original: original)))
        guard let mediaType = response.value(forHTTPHeaderField: "Content-Type") else {
            throw ServiceError.badAnswer(status: response.statusCode)
        }
        return AttachmentBytes(data: data, mediaType: mediaType)
    }

    // MARK: Environments

    func environments() async throws -> ListEnvironmentsResponse {
        try await send(Call(.get, ["v1", "environments"]))
    }

    func putEnvironment(_ name: String) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(name), json: [String: String]()))
    }

    func deleteEnvironment(_ name: String) async throws {
        _ = try await answer(Call(.delete, Self.environmentPath(name)))
    }

    func setVariable(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(environment, "variables", key), json: ["value": value]))
    }

    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await send(Call(.delete, Self.environmentPath(environment, "variables", key)))
    }

    func setNetworkSecret(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView {
        try await send(Call(.put, Self.environmentPath(environment, "network-secrets", key), json: ["value": value]))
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

    // MARK: The models and their keys

    func models() async throws -> ListModelsResponse {
        try await send(Call(.get, ["v1", "models"]))
    }

    private static func credentialPath(_ provider: ModelProvider) -> [String] {
        ["v1", "credentials", "models", provider.rawValue]
    }

    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await send(Call(.get, Self.credentialPath(provider)))
    }

    func setModelCredential(_ provider: ModelProvider, to key: String) async throws -> ModelCredentialStatus {
        try await send(Call(.put, Self.credentialPath(provider), json: ["key": key]))
    }

    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await send(Call(.delete, Self.credentialPath(provider)))
    }

    // MARK: Sign-in

    /// `POST /v1/auth/exchange`: the code from the sign-in redirect and its verifier, for the token. Sent without one.
    func exchangeSignInCode(_ code: String, verifier: String) async throws -> AuthToken {
        var call = Call(.post, ["v1", "auth", "exchange"], json: ["code": code, "codeVerifier": verifier])
        call.authorized = false
        return try await send(call)
    }

    /// `POST /v1/auth/sign-out`: the token this client sends stops working.
    func endSignIn() async throws {
        _ = try await answer(Call(.post, ["v1", "auth", "sign-out"]))
    }
}

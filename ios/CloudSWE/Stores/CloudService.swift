import Foundation

/// One conversation of one session: the pair every conversation route is addressed by.
nonisolated struct ConversationRef: Hashable, Sendable {
    let session: SessionID
    let conversation: ConversationID
}

/// Why a call failed, in the terms a screen can act on. A cancelled task throws `CancellationError` instead.
nonisolated enum ServiceError: Error, Hashable, Sendable {
    /// The server answered with an error. Its message is plain and safe to show as it is.
    case api(code: Open<ApiErrorCode>, message: String, status: Int)
    /// There is no sign-in token, or the server refused it (401). The app goes back to sign-in.
    case signedOut
    /// The request got no answer: no connection, a timeout or a dropped connection. Whether the server acted is
    /// unknown, so a mutation is sent again with the same operation ID and never under a new one.
    case noAnswer
    /// The answer was not what the protocol says: unreadable JSON or an unexpected status.
    case badAnswer(status: Int)

    /// The server's code, when it is one this app knows.
    var code: ApiErrorCode? {
        if case .api(let code, _, _) = self { code.known } else { nil }
    }
}

/// How a conversation's event stream is opened ("What a client does with the stream", rule 8).
nonisolated enum StreamResume: Hashable, Sendable {
    /// No cursor. A `snapshot` follows.
    case fresh
    /// Reconnecting: sent as the `Last-Event-ID` header.
    case lastEventID(String)
    /// Opening from a held transcript: sent as `?after=`.
    case after(EntryID)
}

/// One event off the stream, with its SSE `id:` line when it had one.
nonisolated struct StreamMessage: Hashable, Sendable {
    let id: String?
    let event: SessionEvent
}

/// What `GET …/operations/:operationId` answers: the receipt of the operation that ID named.
nonisolated enum OperationLookup: Hashable, Sendable {
    case message(OperationReceipt)
    case cancel(CancelRunResponse)
}

/// An image's bytes with the media type the server sent.
nonisolated struct AttachmentBytes: Hashable, Sendable {
    let data: Data
    let mediaType: String
}

/// The three reads a conversation's transcript is built from. `ConversationStore` needs nothing else, so its tests
/// script only these.
nonisolated protocol ConversationFeed: Sendable {
    func snapshot(of conversation: ConversationRef) async throws -> Snapshot
    func history(of conversation: ConversationRef, _ query: PageQuery) async throws -> HistoryResponse
    /// The conversation's events until the connection ends. The stream finishes by throwing when the connection
    /// drops or the server closes it; it never reconnects by itself. `ConversationStore` decides when and how.
    func events(of conversation: ConversationRef, resume: StreamResume) -> AsyncThrowingStream<StreamMessage, any Error>
}

/// Every server route, one method each. `Networking/APIClient` is the real one; `Preview/SampleService` answers
/// from sample data, so stores and screens run without a network. Every method throws `ServiceError`.
///
/// A request type that carries an `operationId` is built once by the caller and passed again unchanged on a
/// retry. An implementation never makes or changes an operation ID.
nonisolated protocol CloudService: ConversationFeed {
    // Sessions
    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse
    func sessions(_ query: ListSessionsQuery) async throws -> ListSessionsResponse
    func searchSessions(_ query: SearchSessionsQuery) async throws -> SearchSessionsResponse
    func session(_ id: SessionID) async throws -> Session
    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session
    func archiveSession(_ id: SessionID) async throws -> Session
    func unarchiveSession(_ id: SessionID) async throws -> Session
    func operation(_ id: OperationID, in session: SessionID) async throws -> OperationLookup

    // One conversation
    func submitMessage(_ request: SubmitMessageRequest, to conversation: ConversationRef) async throws -> OperationReceipt
    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse
    func compact(_ request: CompactRequest, in conversation: ConversationRef) async throws
    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt

    // Requests from the agent
    func answerQuestion(_ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest) async throws -> Question
    func answerSecretRequest(
        _ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest
    ) async throws -> SecretRequest

    // Background commands
    func backgroundOutput(
        of command: BackgroundCommandID, in session: SessionID, _ query: BackgroundOutputQuery
    ) async throws -> BackgroundOutput
    func stopBackgroundCommand(_ command: BackgroundCommandID, in session: SessionID) async throws -> BackgroundCommand

    // Files and changes. A read wakes a sleeping sandbox and costs money: call on open and on pull to refresh only.
    func files(in session: SessionID, _ query: FilePathQuery) async throws -> DirectoryListing
    func searchFiles(in session: SessionID, _ query: FileSearchQuery) async throws -> FileSearchResult
    func fileContent(in session: SessionID, _ query: FilePathQuery) async throws -> FileContent
    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes
    func gitRefs(in session: SessionID, _ query: RefsQuery) async throws -> GitRefs

    // Images. `original: false` is the copy the model reads; `true` is the full-size one.
    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment
    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes

    // Environments
    func environments() async throws -> ListEnvironmentsResponse
    func putEnvironment(_ name: String) async throws -> EnvironmentView
    func deleteEnvironment(_ name: String) async throws
    func setVariable(_ key: String, in environment: String, _ request: SetVariableRequest) async throws -> EnvironmentView
    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView
    func setNetworkSecret(
        _ key: String, in environment: String, _ request: SetNetworkSecretRequest
    ) async throws -> EnvironmentView
    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView

    // The signed-in GitHub account and the repositories the GitHub App can reach.
    func account() async throws -> AccountResponse
    func repositories() async throws -> ListRepositoriesResponse

    // The model key. No call ever returns a stored key.
    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus
    func setModelCredential(_ provider: ModelProvider, _ request: SetModelCredentialRequest) async throws -> ModelCredentialStatus
    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus
}

/// Sign-in state for the whole app. `Networking/` holds the real one (GitHub through
/// `ASWebAuthenticationSession` with PKCE, token in the Keychain).
protocol Authenticating: AnyObject, Observable {
    var isSignedIn: Bool { get }
    /// Runs the whole sign-in and stores the token. Throws `CancellationError` when the person closes the sheet.
    func signIn() async throws
    /// Forgets the token. Also called when any request answers 401.
    func signOut()
}

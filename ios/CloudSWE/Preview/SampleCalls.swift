#if DEBUG
import Foundation
import Synchronization

/// One method of `CloudService`, for the knobs that change how a call to it goes.
nonisolated enum SampleRoute: Hashable, Sendable, CaseIterable {
    case createSession, sessions, searchSessions, session, updateSession, archiveSession, unarchiveSession, operation
    case submitMessage, cancelRun, compact, rewind, snapshot, history, events
    case answerQuestion, answerSecretRequest, backgroundOutput, stopBackgroundCommand
    case files, searchFiles, fileContent, changes, gitRefs, uploadAttachment, attachment
    case environments, putEnvironment, deleteEnvironment
    case setVariable, deleteVariable, setNetworkSecret, deleteNetworkSecret
    case account, repositories
    case modelCredential, setModelCredential, deleteModelCredential
}

/// A call `SampleService` received, with what was sent. No case holds a network secret or a model key: only the length.
nonisolated enum SampleCall: Hashable, Sendable {
    case createSession(CreateSessionRequest)
    case sessions(ListSessionsQuery)
    case searchSessions(SearchSessionsQuery)
    case session(SessionID)
    case updateSession(SessionID, UpdateSessionRequest)
    case archiveSession(SessionID)
    case unarchiveSession(SessionID)
    case operation(OperationID, SessionID)
    case submitMessage(SubmitMessageRequest, ConversationRef)
    case cancelRun(CancelRunRequest, ConversationRef)
    case compact(CompactRequest, ConversationRef)
    case rewind(RewindRequest, ConversationRef)
    case snapshot(ConversationRef)
    case history(ConversationRef, PageQuery)
    case events(ConversationRef, StreamResume)
    case answerQuestion(QuestionID, SessionID, AnswerQuestionRequest)
    /// `hosts` is nil for a decline.
    case answerSecretRequest(SecretRequestID, SessionID, hosts: [String]?, valueLength: Int)
    case backgroundOutput(BackgroundCommandID, SessionID, BackgroundOutputQuery)
    case stopBackgroundCommand(BackgroundCommandID, SessionID)
    case files(SessionID, FilePathQuery)
    case searchFiles(SessionID, FileSearchQuery)
    case fileContent(SessionID, FilePathQuery)
    case changes(SessionID, ChangesQuery)
    case gitRefs(SessionID, RefsQuery)
    case uploadAttachment(AttachmentID, SessionID, bytes: Int, mediaType: ImageMediaType, original: Bool)
    case attachment(AttachmentID, SessionID, original: Bool)
    case environments
    case putEnvironment(String)
    case deleteEnvironment(String)
    case setVariable(String, environment: String, SetVariableRequest)
    case deleteVariable(String, environment: String)
    case setNetworkSecret(String, environment: String, hosts: [String], header: String, valueLength: Int)
    case deleteNetworkSecret(String, environment: String)
    case account
    case repositories
    case modelCredential(ModelProvider)
    case setModelCredential(ModelProvider, keyLength: Int)
    case deleteModelCredential(ModelProvider)

    var route: SampleRoute {
        switch self {
        case .createSession: .createSession
        case .sessions: .sessions
        case .searchSessions: .searchSessions
        case .session: .session
        case .updateSession: .updateSession
        case .archiveSession: .archiveSession
        case .unarchiveSession: .unarchiveSession
        case .operation: .operation
        case .submitMessage: .submitMessage
        case .cancelRun: .cancelRun
        case .compact: .compact
        case .rewind: .rewind
        case .snapshot: .snapshot
        case .history: .history
        case .events: .events
        case .answerQuestion: .answerQuestion
        case .answerSecretRequest: .answerSecretRequest
        case .backgroundOutput: .backgroundOutput
        case .stopBackgroundCommand: .stopBackgroundCommand
        case .files: .files
        case .searchFiles: .searchFiles
        case .fileContent: .fileContent
        case .changes: .changes
        case .gitRefs: .gitRefs
        case .uploadAttachment: .uploadAttachment
        case .attachment: .attachment
        case .environments: .environments
        case .putEnvironment: .putEnvironment
        case .deleteEnvironment: .deleteEnvironment
        case .setVariable: .setVariable
        case .deleteVariable: .deleteVariable
        case .setNetworkSecret: .setNetworkSecret
        case .deleteNetworkSecret: .deleteNetworkSecret
        case .account: .account
        case .repositories: .repositories
        case .modelCredential: .modelCredential
        case .setModelCredential: .setModelCredential
        case .deleteModelCredential: .deleteModelCredential
        }
    }
}

/// How a call goes instead of answering at once.
nonisolated enum SampleBehaviour: Sendable {
    /// Throws the error and changes nothing.
    case fail(ServiceError)
    /// Waits until the gate is released, then answers.
    case hold(SampleGate)
    /// Answers from the state now, and delivers that answer once the gate is released: by then it may be stale. On
    /// `events` it is the same as `hold`.
    case holdAnswer(SampleGate)
    /// Waits that long, then answers.
    case delay(Duration)
}

/// Holds calls until released. A held call whose task is cancelled throws `CancellationError`.
nonisolated final class SampleGate: Sendable {
    private struct Waiting {
        var isReleased = false
        var arrivals = 0
        var held: [AsyncStream<Void>.Continuation] = []
        var watchers: [(count: Int, continuation: AsyncStream<Void>.Continuation)] = []
    }

    private let waiting = Mutex(Waiting())

    /// Lets every held call through, and every later one.
    func release() {
        let held = waiting.withLock { waiting in
            waiting.isReleased = true
            defer { waiting.held = [] }
            return waiting.held
        }
        for continuation in held { continuation.finish() }
    }

    /// Returns once `count` calls have reached the gate, so a test can order what happens next without sleeping.
    func arrived(_ count: Int = 1) async {
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        let isThere = waiting.withLock { waiting in
            if waiting.arrivals >= count { return true }
            waiting.watchers.append((count, continuation))
            return false
        }
        if isThere { return }
        for await _ in stream {}
    }

    func pass() async throws {
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        let (isReleased, due) = waiting.withLock { waiting in
            waiting.arrivals += 1
            let arrivals = waiting.arrivals
            let due = waiting.watchers.filter { $0.count <= arrivals }.map(\.continuation)
            waiting.watchers.removeAll { $0.count <= arrivals }
            if !waiting.isReleased { waiting.held.append(continuation) }
            return (waiting.isReleased, due)
        }
        for watcher in due { watcher.finish() }
        // Iteration ends when the gate finishes the stream, or at once when this task is cancelled.
        if !isReleased { for await _ in stream {} }
        try Task.checkCancellation()
    }
}
#endif

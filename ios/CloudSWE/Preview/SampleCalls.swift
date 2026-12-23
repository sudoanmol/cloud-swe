#if DEBUG
import Foundation
import Synchronization

/// One method of `CloudService`, for the knobs that change how a call to it goes. Named as its `SampleCall`.
nonisolated enum SampleRoute: String, Sendable {
    case createSession, sessions, searchSessions, session, updateSession, archiveSession, unarchiveSession
    case submitMessage, cancelRun, compact, rewind, history, events
    case answerQuestion, answerSecretRequest, backgroundOutput, stopBackgroundCommand
    case files, searchFiles, fileContent, changes, gitRefs, uploadAttachment, attachment
    case environments, putEnvironment, deleteEnvironment
    case setVariable, deleteVariable, setNetworkSecret, deleteNetworkSecret
    case account, repositories
    case models, modelCredential, setModelCredential, deleteModelCredential
}

/// A call `SampleService` received, with what was sent. No case holds a network secret or a model key: only the length.
nonisolated enum SampleCall: Hashable, Sendable {
    case createSession(CreateSessionRequest)
    case sessions(archived: Bool, after: Cursor?)
    case searchSessions(String, after: Cursor?)
    case session(SessionID)
    case updateSession(SessionID, UpdateSessionRequest)
    case archiveSession(SessionID)
    case unarchiveSession(SessionID)
    case submitMessage(SubmitMessageRequest, ConversationRef)
    case cancelRun(CancelRunRequest, ConversationRef)
    case compact(ConversationRef)
    case rewind(RewindRequest, ConversationRef)
    case history(ConversationRef, before: Cursor)
    case events(ConversationRef, StreamResume)
    case answerQuestion(QuestionID, SessionID, AnswerQuestionRequest)
    case answerSecretRequest(SecretRequestID, SessionID, isDeclined: Bool, valueLength: Int)
    case backgroundOutput(BackgroundCommandID, SessionID, from: Int)
    case stopBackgroundCommand(BackgroundCommandID, SessionID)
    case files(SessionID, path: String)
    case searchFiles(SessionID, String)
    case fileContent(SessionID, path: String)
    case changes(SessionID, ChangesQuery)
    case gitRefs(SessionID, repo: String?)
    case uploadAttachment(AttachmentID, SessionID, bytes: Int, mediaType: ImageMediaType, original: Bool)
    case attachment(AttachmentID, SessionID, original: Bool)
    case environments
    case putEnvironment(String)
    case deleteEnvironment(String)
    case setVariable(String, environment: String, value: String)
    case deleteVariable(String, environment: String)
    case setNetworkSecret(String, environment: String, valueLength: Int)
    case deleteNetworkSecret(String, environment: String)
    case account
    case repositories
    case models
    case modelCredential(ModelProvider)
    case setModelCredential(ModelProvider, keyLength: Int)
    case deleteModelCredential(ModelProvider)

    /// The case's own name, whatever it carries.
    var route: SampleRoute {
        SampleRoute(rawValue: Mirror(reflecting: self).children.first?.label ?? "\(self)")!
    }
}

/// How a call goes instead of answering at once.
nonisolated enum SampleBehaviour: Sendable {
    /// Throws the error and changes nothing.
    case fail(ServiceError)
    /// Waits until the gate is released, then answers.
    case hold(SampleGate)
    /// Answers from the state now, and delivers that answer once the gate is released: by then it may be stale. Does
    /// nothing on `events`.
    case holdAnswer(SampleGate)
    /// Waits that long, then answers.
    case delay(Duration)
}

/// Holds calls until released. A held call whose task is cancelled throws `CancellationError`.
nonisolated final class SampleGate: Sendable {
    private let arrival = Signal()
    private let opening = Signal()

    /// Lets every held call through, and every later one.
    func release() { opening.send() }

    /// Returns once a call has reached the gate, so a test can order what happens next without sleeping.
    func arrived() async { await arrival.wait() }

    func pass() async throws {
        arrival.send()
        await opening.wait()
        try Task.checkCancellation()
    }

    /// Sent once. A wait returns when it is, or at once after that or when its task is cancelled.
    private final class Signal: Sendable {
        private let state = Mutex((isSent: false, waiting: [AsyncStream<Never>.Continuation]()))

        func send() {
            let waiting = state.withLock { state in
                defer { state = (true, []) }
                return state.waiting
            }
            for continuation in waiting { continuation.finish() }
        }

        func wait() async {
            let (stream, continuation) = AsyncStream<Never>.makeStream()
            state.withLock { state in
                if state.isSent { continuation.finish() } else { state.waiting.append(continuation) }
            }
            for await _ in stream {}
        }
    }
}
#endif

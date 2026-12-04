import Foundation
import Observation

/// What the new-chat sheet holds and does: the chosen repository, branch and environment, the composer, and starting
/// the chat. Its owner keeps it for as long as the choices should last, across the sheet closing and opening.
@Observable
final class NewChatModel {
    /// A first message on its way: first the session is created, then the message is sent to it.
    struct Starting: Equatable {
        let text: String
        /// The outbox item in flight.
        var operation: OperationID
    }

    var repo: RepoChoice? {
        didSet {
            if repo?.id != oldValue?.id { branch = nil }
        }
    }
    /// Nil clones the repository's default branch.
    var branch: String?
    /// Nil is the empty default environment.
    var environment: String?
    private(set) var starting: Starting?

    @ObservationIgnored let environments: EnvironmentStore
    @ObservationIgnored let modelKey: ModelKeyStore
    @ObservationIgnored let sessions: SessionListStore
    @ObservationIgnored let outbox: Outbox
    /// Told the new session once its first message is accepted. The sheet sets it while it is on screen.
    @ObservationIgnored var onStarted: ((SessionID) -> Void)?
    @ObservationIgnored private let drafts: ComposerDrafts
    @ObservationIgnored private let defaults: UserDefaults
    /// A creation whose session has no first message yet: after a sign-out, or a refused message. Sending again with
    /// the same choices reuses its operation ID, or its session, instead of making a second one.
    @ObservationIgnored private var unused: (request: CreateSessionRequest, session: Session?)?

    @ObservationIgnored private(set) lazy var composer = ComposerModel(
        key: .newChat, drafts: drafts,
        target: .newChat(submit: { [weak self] submission in
            try await self?.start(submission)
        }))

    init(
        environments: EnvironmentStore, modelKey: ModelKeyStore, sessions: SessionListStore, outbox: Outbox,
        drafts: ComposerDrafts, defaults: UserDefaults = .standard
    ) {
        self.environments = environments
        self.modelKey = modelKey
        self.sessions = sessions
        self.outbox = outbox
        self.drafts = drafts
        self.defaults = defaults
    }

    /// The request in flight got no answer and the outbox is trying again.
    var isWaitingForAnswer: Bool {
        guard let operation = starting?.operation, let item = outbox.pending.first(where: { $0.id == operation })
        else { return false }
        if case .retrying = item.status { return true }
        return false
    }

    /// Creates the session and sends the first message to it. A throw makes the composer take the draft back and show
    /// the message.
    func start(_ submission: ComposerSubmission) async throws {
        // The composer is disabled while a chat starts; this keeps a second message from making a second session.
        guard starting == nil else { throw CancellationError() }
        if modelKey.needsKey { throw Self.missingKey }
        starting = Starting(text: submission.text, operation: submission.operationId)
        defer { starting = nil }

        let session = try await newSession()
        starting?.operation = submission.operationId
        let conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
        do {
            try await outbox.send(submission.request(mode: .reject), images: submission.images, to: conversation)
        } catch ServiceError.signedOut {
            // The outbox keeps the message and sends it after sign-in.
            finish()
            throw ServiceError.signedOut
        } catch let error as ServiceError where error.code == .sessionNotFound {
            unused = nil
            throw error
        }
        finish()
        onStarted?(session.id)
    }

    private func newSession() async throws -> Session {
        var request = CreateSessionRequest(
            operationId: .random(), environment: environment,
            repo: repo.map { InitialRepo(url: $0.url, branch: branch) }, model: ModelChoice(defaults: defaults))
        if let unused {
            var same = unused.request
            same.operationId = request.operationId
            if same == request {
                if let session = unused.session { return session }
                request = unused.request
            }
        }
        unused = (request, nil)
        starting?.operation = request.operationId
        do {
            let session = try await outbox.createSession(request).session
            unused = (request, session)
            return session
        } catch ServiceError.signedOut {
            // The composer leaves a signed-out message to the outbox, but this one isn't in it yet.
            throw Self.signedOutBeforeSending
        } catch {
            unused = nil
            throw error
        }
    }

    private func finish() {
        unused = nil
        repo = nil
        environment = nil
    }

    private static let missingKey = ServiceError.api(
        code: .known(.modelUnavailable), message: "Add your Anthropic API key to start a chat.", status: 503)

    private static let signedOutBeforeSending = ServiceError.api(
        code: .known(.unauthorized), message: "You're signed out. Sign in, then send again.", status: 401)
}

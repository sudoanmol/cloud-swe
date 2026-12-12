import Foundation
import Observation

/// What the new-chat sheet holds and does: the chosen repository, branch and environment, the composer, and starting
/// the chat. Its owner keeps it for as long as the choices should last, across the sheet closing and opening.
@Observable
final class NewChatModel {
    var repo: RepoChoice? {
        didSet {
            if repo?.id != oldValue?.id { branch = nil }
        }
    }
    /// Nil clones the repository's default branch.
    var branch: String?
    /// Nil is the empty default environment.
    var environment: String?
    /// The outbox item in flight while a chat starts: the new chat's, which carries its first message, or the message's
    /// alone when it goes to a chat made earlier.
    private(set) var inFlight: OperationID?

    @ObservationIgnored let environments: EnvironmentStore
    @ObservationIgnored let modelKey: ModelKeyStore
    @ObservationIgnored let sessions: SessionListStore
    @ObservationIgnored let outbox: Outbox
    /// Told the new session once its first message is accepted. The sheet sets it while it is on screen.
    @ObservationIgnored var onStarted: ((SessionID) -> Void)?
    @ObservationIgnored private let drafts: ComposerDrafts
    @ObservationIgnored private let defaults: UserDefaults
    /// A chat that was created but whose first message was refused. Sending again with the same choices sends the
    /// message to it instead of making a second chat.
    @ObservationIgnored private var unused: (request: CreateSessionRequest, session: Session)?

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
        guard let inFlight, let item = outbox.pending.first(where: { $0.id == inFlight }) else { return false }
        if case .retrying = item.status { return true }
        return false
    }

    /// Creates the session and sends the first message to it, as one outbox item: if the app is killed in between,
    /// the outbox finishes both after the restart. A throw leaves the draft in the composer, with the reason.
    func start(_ submission: ComposerSubmission) async throws {
        // The composer is disabled while a chat starts; this keeps a second message from making a second session.
        guard inFlight == nil else { throw CancellationError() }
        if modelKey.needsKey { throw Self.missingKey }
        defer { inFlight = nil }

        let request = CreateSessionRequest(
            operationId: .random(), environment: environment,
            repo: repo.map { InitialRepo(url: $0.url, branch: branch) }, model: ModelChoice(defaults: defaults))
        let message = submission.request(mode: .reject)
        var session: Session
        do {
            if let unused, Self.sameChoices(unused.request, request) {
                session = unused.session
                inFlight = submission.operationId
                let conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
                try await outbox.send(message, images: submission.images, to: conversation)
            } else {
                unused = nil
                inFlight = request.operationId
                var created: Session?
                try await outbox.startChat(request, firstMessage: message, images: submission.images) { response in
                    created = response.session
                    self.unused = (request, response.session)
                }
                guard let created else { preconditionFailure("A chat's message was answered before its creation") }
                session = created
            }
        } catch ServiceError.signedOut {
            // The outbox keeps the chat and its message, and sends both after sign-in.
            finish()
            throw ServiceError.signedOut
        } catch let error as ServiceError where error.code == .sessionNotFound {
            unused = nil
            throw error
        }
        finish()
        onStarted?(session.id)
    }

    /// The same repository, branch, environment and model: the operation ID aside, the same chat.
    private static func sameChoices(_ first: CreateSessionRequest, _ second: CreateSessionRequest) -> Bool {
        var first = first
        first.operationId = second.operationId
        return first == second
    }

    private func finish() {
        unused = nil
        repo = nil
        environment = nil
    }

    private static let missingKey = ServiceError.api(
        code: .known(.modelUnavailable), message: "Add your Anthropic API key to start a chat.", status: 503)
}

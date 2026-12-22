import Observation
import UIKit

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
    @ObservationIgnored let catalogue: ModelCatalogue
    @ObservationIgnored let modelKeys: ModelKeyStore
    @ObservationIgnored let sessions: SessionListStore
    @ObservationIgnored let outbox: Outbox
    /// The chat being started, from Send until the next start: the starting screen draws it, and hands over to the
    /// chat once it is created and its first message accepted.
    private(set) var starting: StartingChat?

    /// Told a start's ID the moment Send passes the checks made on the phone, before any answer: the app shows the
    /// starting chat. Set once by the app (`AppModel`), not by the sheet, so it outlives the sheet closing.
    @ObservationIgnored var onStarting: ((OperationID) -> Void)?
    /// Told when a start ends without a chat to show. `refused` is true for the server's final refusal, whose draft
    /// and reason are back in the composer; false after a sign-out, when the outbox keeps the chat and its message.
    @ObservationIgnored var onStartFailed: ((OperationID, _ refused: Bool) -> Void)?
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
        environments: EnvironmentStore, catalogue: ModelCatalogue, modelKeys: ModelKeyStore, sessions: SessionListStore,
        outbox: Outbox, drafts: ComposerDrafts, defaults: UserDefaults = .standard
    ) {
        self.environments = environments
        self.catalogue = catalogue
        self.modelKeys = modelKeys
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
    /// the outbox finishes both after the restart. Once the phone's own checks pass, the starting chat is shown at
    /// once (`onStarting`), and `starting` follows the creation and the message. A throw leaves the draft in the
    /// composer, with the reason.
    func start(_ submission: ComposerSubmission) async throws {
        // The composer is disabled while a chat starts; this keeps a second message from making a second session.
        guard inFlight == nil else { throw CancellationError() }
        let model = catalogue.offered(ModelChoice(defaults: defaults))
        if modelKeys.needsKey(model.provider) { throw Self.missingKey(model.provider) }
        defer { inFlight = nil }

        let request = CreateSessionRequest(
            operationId: .random(), environment: environment,
            repo: repo.map { InitialRepo(url: $0.url, branch: branch) }, model: model)
        let message = submission.request(mode: .reject)
        let reused = unused.flatMap { Self.sameChoices($0.request, request) ? $0.session : nil }
        let id = reused == nil ? request.operationId : submission.operationId
        inFlight = id
        starting = StartingChat(
            id: id, text: submission.text, images: submission.images, thumbnails: thumbnails(of: submission),
            folder: repo?.title, modelName: catalogue.name(of: model), modelEffort: model.effort?.displayName,
            session: reused)
        onStarting?(id)

        var session: Session
        do {
            if let reused {
                session = reused
                let conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
                try await outbox.send(message, images: submission.images, to: conversation)
            } else {
                unused = nil
                var created: Session?
                try await outbox.startChat(request, firstMessage: message, images: submission.images) { response in
                    created = response.session
                    self.unused = (request, response.session)
                    self.starting?.session = response.session
                }
                guard let created else { preconditionFailure("A chat's message was answered before its creation") }
                session = created
            }
        } catch ServiceError.signedOut {
            // The outbox keeps the chat and its message, and sends both after sign-in.
            finish()
            fail(id, refused: false)
            throw ServiceError.signedOut
        } catch let error as ServiceError where error.code == .sessionNotFound {
            unused = nil
            fail(id, refused: true)
            throw error
        } catch is CancellationError {
            fail(id, refused: false)
            throw CancellationError()
        } catch {
            fail(id, refused: true)
            throw error
        }
        finish()
        starting?.session = session
        starting?.isAccepted = true
    }

    /// The starting screen is gone, replaced by the chat or left: what it drew can go too. A start still on its way
    /// carries on in the outbox.
    func forget(starting id: OperationID) {
        if starting?.id == id { starting = nil }
    }

    private func fail(_ id: OperationID, refused: Bool) {
        if starting?.id == id { starting = nil }
        onStartFailed?(id, refused)
    }

    /// The composer's thumbnails of the message's images, so the starting screen shows them without decoding again.
    private func thumbnails(of submission: ComposerSubmission) -> [AttachmentID: UIImage] {
        let sent = Set(submission.images.map(\.id))
        var thumbnails: [AttachmentID: UIImage] = [:]
        for image in composer.images where sent.contains(image.id) {
            thumbnails[image.id] = image.thumbnail
        }
        return thumbnails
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

    private static func missingKey(_ provider: ModelProvider) -> ServiceError {
        .api(
            code: .known(.modelUnavailable), message: "Add your \(provider.displayName) API key to start a chat.",
            status: 503)
    }
}

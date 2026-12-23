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
    @ObservationIgnored private let outbox: Outbox
    /// The chat being started, from Send until the next start: the starting screen draws it, and hands over to the
    /// chat once it is created and its first message accepted.
    private(set) var starting: StartingChat?

    @ObservationIgnored private let navigator: Navigator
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
        environments: EnvironmentStore, catalogue: ModelCatalogue, modelKeys: ModelKeyStore, outbox: Outbox,
        drafts: ComposerDrafts, navigator: Navigator, defaults: UserDefaults = .standard
    ) {
        self.environments = environments
        self.catalogue = catalogue
        self.modelKeys = modelKeys
        self.outbox = outbox
        self.drafts = drafts
        self.navigator = navigator
        self.defaults = defaults
    }

    /// The request in flight got no answer and the outbox is trying again.
    var isWaitingForAnswer: Bool {
        outbox.pending.contains { $0.id == inFlight && $0.isRetrying }
    }

    /// Creates the session and sends the first message to it, as one outbox item: if the app is killed in between,
    /// the outbox finishes both after the restart. Once the phone's own checks pass, the starting chat is shown at
    /// once, and `starting` follows the creation and the message. A throw leaves the draft in the composer, with the
    /// reason.
    func start(_ submission: ComposerSubmission) async throws {
        // The composer is disabled while a chat starts; this keeps a second message from making a second session.
        guard inFlight == nil else { throw CancellationError() }
        let model = catalogue.offered(DefaultModelChoice(store: defaults).wrappedValue)
        if modelKeys.needsKey(model.provider) {
            throw ServiceError.api(
                code: .known(.modelUnavailable),
                message: "Add your \(model.provider.displayName) API key to start a chat.", status: 503)
        }
        defer { inFlight = nil }

        let request = CreateSessionRequest(
            operationId: .random(), environment: environment,
            repo: repo.map { InitialRepo(url: $0.url, branch: branch) }, model: model)
        let message = submission.request(mode: .reject)
        let reused = unused.flatMap { Self.sameChoices($0.request, request) ? $0.session : nil }
        let id = reused == nil ? request.operationId : submission.operationId
        inFlight = id
        // The composer's thumbnails, so the starting screen shows the images without decoding them again.
        let thumbnails = composer.images.compactMap { image in image.thumbnail.map { (image.id, $0) } }
        starting = StartingChat(
            id: id, text: submission.text, images: submission.images,
            thumbnails: Dictionary(thumbnails) { first, _ in first },
            folder: repo?.title, modelName: catalogue.name(of: model), modelEffort: model.effort?.displayName,
            session: reused)
        navigator.show(starting: id)

        do {
            if let reused {
                let conversation = ConversationRef(session: reused.id, conversation: reused.activeConversationId)
                try await outbox.send(message, images: submission.images, to: conversation)
            } else {
                unused = nil
                try await outbox.startChat(request, firstMessage: message, images: submission.images) { response in
                    self.unused = (request, response.session)
                    self.starting?.session = response.session
                }
            }
        } catch {
            let reason = error as? ServiceError
            // Signed out, the outbox keeps the chat and its message, and sends both after sign-in.
            if reason == .signedOut { forgetChoices() }
            if reason?.code == .sessionNotFound { unused = nil }
            forget(starting: id)
            // The server's final refusal: the draft and the reason are back in the composer.
            let isRefused = reason != .signedOut && !(error is CancellationError)
            navigator.leave(starting: id, reopensNewChat: isRefused)
            throw error
        }
        forgetChoices()
        starting?.isAccepted = true
    }

    /// The starting screen is gone, replaced by the chat or left: what it drew can go too. A start still on its way
    /// carries on in the outbox.
    func forget(starting id: OperationID) {
        if starting?.id == id { starting = nil }
    }

    /// The same repository, branch, environment and model: the operation ID aside, the same chat.
    private static func sameChoices(_ first: CreateSessionRequest, _ second: CreateSessionRequest) -> Bool {
        var first = first
        first.operationId = second.operationId
        return first == second
    }

    private func forgetChoices() {
        unused = nil
        repo = nil
        environment = nil
    }
}

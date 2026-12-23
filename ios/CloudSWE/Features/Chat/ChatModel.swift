import Foundation
import Observation

/// One open chat: its live transcript and its composer. The app keeps it while signed in, so a draft, an edit in
/// progress, the loaded history and where the person was reading outlive leaving the chat and coming back.
@Observable
final class ChatModel {
    let id: SessionID
    /// Nil until the chat's conversation is known.
    private(set) var store: ConversationStore?
    /// Why the chat couldn't be opened.
    private(set) var failure: String?
    /// The model the person just picked, shown until the server's session says the same.
    var pickedModel: ModelChoice?
    let composer: ComposerModel
    /// The rename alert's chat and title, while it is up.
    var renaming: ChatRename?
    /// A request to compact the context is on its way.
    private(set) var isCompacting = false
    /// Where the person was in the transcript when they left, and the rows they had opened. The screen reads it
    /// once, when it opens, so nothing watches it.
    @ObservationIgnored var place = TranscriptPlace()
    /// The chat's row in the list when it was opened from one: what its header says until its session arrives.
    @ObservationIgnored private(set) var listed: SessionSummary?

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let catalogue: ModelCatalogue
    @ObservationIgnored private let sessions: SessionListStore

    init(
        id: SessionID, service: any CloudService, catalogue: ModelCatalogue, sessions: SessionListStore, outbox: Outbox,
        drafts: ComposerDrafts
    ) {
        self.id = id
        self.service = service
        self.catalogue = catalogue
        self.sessions = sessions
        composer = ComposerModel(key: .session(id), drafts: drafts, target: .chat(outbox: outbox, service: service))
    }

    /// Finds the chat's conversation, from the loaded lists or the server, and makes its store.
    func open() async {
        guard store == nil else { return }
        failure = nil
        let listed = (sessions.chats.rows + sessions.archived.rows).first { $0.id == id }
        if let listed {
            self.listed = listed
            hold(listed.activeConversationId)
            return
        }
        do {
            let conversation = try await service.session(id).activeConversationId
            // The chat's creation may have answered meanwhile and opened it (`open(created:)`): keep that store.
            if store == nil { hold(conversation) }
        } catch is CancellationError {
        } catch {
            failure = ServiceError(thrown: error).sentence
        }
    }

    /// Opens a chat this phone just created, from the creation's answer, so nothing is fetched first.
    func open(created session: Session) {
        guard store == nil, session.id == id else { return }
        failure = nil
        hold(session.activeConversationId)
    }

    private func hold(_ conversation: ConversationID) {
        let store = ConversationStore(feed: service, conversation: ConversationRef(session: id, conversation: conversation))
        composer.onRewound = { [weak store] receipt, entry in store?.rewound(receipt, before: entry) }
        composer.onConversationMoved = { [weak store] in store?.reconnect() }
        self.store = store
    }

    /// What the composer's chip shows: the pick in flight, or the session's model.
    var modelChoice: ModelChoice? {
        if let pickedModel { return pickedModel }
        guard let model = store?.session?.model, let provider = ModelProvider(rawValue: model.provider) else {
            return nil
        }
        return ModelChoice(provider: provider, id: model.id, effort: model.effort.known)
    }

    /// The chip's words.
    var modelName: String {
        if let pickedModel { return catalogue.name(of: pickedModel) }
        return store?.session.map { catalogue.name(ofModel: $0.model.id, from: $0.model.provider) } ?? ""
    }

    var modelEffort: String? {
        (modelChoice?.effort ?? store?.session?.model.effort.known)?.displayName
    }

    /// Changes the chat's model, once the session says which one it is on. A refusal puts the old one back and says why
    /// above the composer.
    func pick(_ choice: ModelChoice) {
        guard store?.session != nil, choice != modelChoice else { return }
        pickedModel = choice
        Task {
            do {
                _ = try await service.updateSession(id, UpdateSessionRequest(model: choice))
            } catch is CancellationError {
            } catch {
                if pickedModel == choice { pickedModel = nil }
                composer.notice = ServiceError(thrown: error).sentence
            }
        }
    }

    /// Asks for the context to be compacted now. `compaction_running` means it already is, so nothing went wrong.
    func compact() async throws {
        guard let store, !isCompacting else { return }
        isCompacting = true
        defer { isCompacting = false }
        do {
            try await service.compact(store.conversation)
        } catch let error as ServiceError where error.code == .compactionRunning {}
    }
}

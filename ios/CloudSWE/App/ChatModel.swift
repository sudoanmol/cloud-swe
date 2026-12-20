import Foundation
import Observation

/// One open chat: its live transcript and its composer. The app keeps it while signed in, so a draft, an edit in
/// progress, the loaded history and where the person was reading outlive leaving the chat and coming back.
@Observable
final class ChatModel {
    enum OpeningState {
        case opening
        case open(ConversationStore)
        case failed(String)
    }

    let id: SessionID
    private(set) var state: OpeningState = .opening
    /// Nil until the chat's conversation is known.
    var store: ConversationStore? {
        if case .open(let store) = state { store } else { nil }
    }
    /// Why the chat couldn't be opened.
    var failure: String? {
        if case .failed(let message) = state { message } else { nil }
    }
    /// The model the person just picked, shown until the server's session says the same.
    var pickedModel: ModelChoice?
    let composer: ComposerModel
    /// The "…" menu's actions and alerts.
    let menu: ChatMenuModel
    /// Where the person was in the transcript when they left, and the rows they had opened. The screen reads it
    /// once, when it opens, so nothing watches it.
    @ObservationIgnored var place = TranscriptPlace()
    /// The chat's row in the list when it was opened from one: what its header says until its session arrives.
    @ObservationIgnored private(set) var listed: SessionSummary?

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let sessions: SessionListStore

    init(id: SessionID, service: any CloudService, sessions: SessionListStore, outbox: Outbox, drafts: ComposerDrafts) {
        self.id = id
        self.service = service
        self.sessions = sessions
        composer = ComposerModel(key: .session(id), drafts: drafts, target: .chat(outbox: outbox, service: service))
        menu = ChatMenuModel(store: sessions, service: service)
    }

    /// Finds the chat's conversation, from the loaded lists or the server, and makes its store.
    func open() async {
        switch state {
        case .opening: break
        case .failed: state = .opening
        case .open: return
        }
        let listed = (sessions.chats.rows + sessions.archived.rows).first { $0.id == id }
        if let listed {
            self.listed = listed
            hold(listed.activeConversationId)
            return
        }
        do {
            let conversation = try await service.session(id).activeConversationId
            // The chat's creation may have answered meanwhile and opened it (`open(created:)`): keep that store.
            if case .opening = state { hold(conversation) }
        } catch is CancellationError {
        } catch {
            if case .opening = state { state = .failed(ChatErrorText.message(for: error)) }
        }
    }

    /// Opens a chat this phone just created, from the creation's answer, so nothing is fetched first.
    func open(created session: Session) {
        guard store == nil, session.id == id else { return }
        hold(session.activeConversationId)
    }

    private func hold(_ conversation: ConversationID) {
        let store = ConversationStore(feed: service, conversation: ConversationRef(session: id, conversation: conversation))
        composer.onRewound = { [weak store] receipt, entry in store?.rewound(receipt, before: entry) }
        composer.onConversationMoved = { [weak store] in store?.reconnect() }
        state = .open(store)
    }

    /// What the composer's chip shows: the pick in flight, or the session's model.
    var modelChoice: ModelChoice? {
        if let pickedModel { return pickedModel }
        guard let model = store?.session?.model, let id = ModelID(rawValue: model.id) else { return nil }
        return ModelChoice(id: id, effort: model.effort.known)
    }

    /// The chip's words. A model this build doesn't list shows its raw name.
    var modelName: String {
        modelChoice?.id.displayName ?? store?.session?.model.id ?? ""
    }

    var modelEffort: String? {
        (modelChoice?.effort ?? store?.session?.model.effort.known)?.displayName
    }

    /// Changes the chat's model. A refusal puts the old one back and says why above the composer.
    func pick(_ choice: ModelChoice) {
        guard choice != modelChoice else { return }
        pickedModel = choice
        Task {
            do {
                _ = try await service.updateSession(id, UpdateSessionRequest(model: choice))
            } catch is CancellationError {
            } catch {
                if pickedModel == choice { pickedModel = nil }
                composer.notice = ChatErrorText.message(for: error)
            }
        }
    }
}

import Foundation
import Observation

/// Everything the signed-in app shares: the service, where the app is, and the stores every screen reads. Made at
/// sign-in and dropped at sign-out, so nothing of one sign-in is left for the next.
@Observable
final class AppModel {
    let auth: any Authenticating
    let service: any CloudService
    let navigator = Navigator()
    let readState = ReadState()
    let drafts = ComposerDrafts()
    let sessions: SessionListStore
    let environments: EnvironmentStore
    let modelKey: ModelKeyStore
    /// The search tab's text, held here because the field belongs to the tab bar, not to the search screen.
    let search: SearchModel
    let outbox: Outbox
    /// One for the app, so a new chat's draft, its choices and a creation in flight outlive the sheet closing.
    let newChat: NewChatModel

    @ObservationIgnored private var chats: [SessionID: ChatModel] = [:]

    init(auth: any Authenticating, service: any CloudService, outboxDirectory: URL = AppModel.outboxDirectory) {
        self.auth = auth
        self.service = service
        sessions = SessionListStore(service: service)
        environments = EnvironmentStore(service: service)
        modelKey = ModelKeyStore(service: service)
        search = SearchModel(store: sessions)
        outbox = Outbox(service: service, directory: outboxDirectory)
        newChat = NewChatModel(
            environments: environments, modelKey: modelKey, sessions: sessions, outbox: outbox, drafts: drafts)
        // Requests the last run of the app left unanswered are sent again, under their saved operation IDs.
        outbox.resume()
    }

    /// The chat's model, made the first time the chat is opened.
    func chat(_ id: SessionID) -> ChatModel {
        if let chat = chats[id] { return chat }
        let chat = ChatModel(id: id, service: service, sessions: sessions, outbox: outbox, drafts: drafts)
        chats[id] = chat
        return chat
    }

    static var outboxDirectory: URL {
        URL.applicationSupportDirectory.appending(path: "Outbox", directoryHint: .isDirectory)
    }
}

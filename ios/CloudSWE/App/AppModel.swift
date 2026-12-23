import Foundation
import Observation

/// Everything the signed-in app shares: the service, where the app is, and the stores every screen reads. Made at
/// sign-in and dropped at sign-out, so nothing of one sign-in is left for the next.
@Observable
final class AppModel {
    let service: any CloudService
    /// What this phone keeps of the sign-in.
    let kept: KeptAnswers
    let navigator = Navigator()
    let readState = ReadState()
    let drafts = ComposerDrafts()
    let sessions: SessionListStore
    /// Every open question and secret request, for the Inbox and its badge. One for the sign-in: it is what the chat
    /// list tells when a chat is archived.
    let requests: InboxRequests
    let environments: EnvironmentStore
    /// The models the server offers, read when the app opens and each time a picker does.
    let catalogue: ModelCatalogue
    let modelKeys: ModelKeyStore
    /// The GitHub login and picture, read when Settings first appears and kept on the phone between launches.
    let account: AccountStore
    /// The repositories the GitHub App reaches, read when the new chat's picker opens.
    let repositories: RemoteList<AccessibleRepository>
    /// The search tab's text, held here because the field belongs to the tab bar, not to the search screen.
    let search: SearchModel
    let outbox: Outbox
    /// One for the app, so a new chat's draft, its choices and a creation in flight outlive the sheet closing.
    let newChat: NewChatModel

    @ObservationIgnored private var chats: [SessionID: ChatModel] = [:]
    private let endSignIn: () -> Void

    init(
        service: any CloudService, outboxDirectory: URL = AppModel.outboxDirectory, kept: KeptAnswers = .none,
        fetchAvatar: @escaping AccountStore.AvatarFetch = AccountStore.fetchOverNetwork,
        endSignIn: @escaping () -> Void = {}
    ) {
        self.service = service
        self.kept = kept
        self.endSignIn = endSignIn
        sessions = SessionListStore(service: service, kept: kept)
        requests = InboxRequests(service: service, sessions: sessions)
        environments = EnvironmentStore(service: service, kept: kept)
        catalogue = ModelCatalogue(service: service, kept: kept)
        modelKeys = ModelKeyStore(service: service, kept: kept)
        account = AccountStore(service: service, kept: kept, fetchAvatar: fetchAvatar)
        repositories = RemoteList(now: { .now }) { _ in (try await service.repositories().repositories, nil) }
        search = SearchModel(store: sessions)
        outbox = Outbox(service: service, directory: outboxDirectory)
        newChat = NewChatModel(
            environments: environments, catalogue: catalogue, modelKeys: modelKeys, outbox: outbox, drafts: drafts,
            navigator: navigator)
        sessions.openChatSessions = { [weak self] in self?.chats.values.compactMap { $0.store?.session } ?? [] }
        // A message refused with no one waiting, such as one sent again below, goes back to its chat's composer.
        outbox.onReturned = { [weak self] returned in self?.chat(returned.session).composer.giveBack(returned) }
        // Requests the last run of the app left unanswered are sent again, under their saved operation IDs.
        outbox.resume()
    }

    /// The sign-out Settings offers, which also forgets the unsent messages and what was read. The one a refused token
    /// causes doesn't come here, so the messages it left unsent go out after the next sign-in.
    func signOut() {
        endSignIn()
        outbox.discardAll()
        readState.reset()
    }

    /// The chat's model, made the first time the chat is opened.
    func chat(_ id: SessionID) -> ChatModel {
        if let chat = chats[id] { return chat }
        let chat = ChatModel(
            id: id, service: service, catalogue: catalogue, sessions: sessions, outbox: outbox, drafts: drafts)
        chats[id] = chat
        return chat
    }

    /// The person left a chat: it counts as read up to what they saw of it.
    func chatClosed(_ id: SessionID) {
        guard let session = chats[id]?.store?.session else { return }
        readState.markRead(id, updatedAt: session.updatedAt)
    }

    /// The app is in the foreground again: lists fetched a moment ago stay as they are.
    func becameActive() async {
        outbox.retryNow()
        async let lists: Void = sessions.refreshLoaded(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        async let inbox: Void = requests.refresh(ifOlderThan: InboxRequests.refreshAfter)
        _ = await (lists, inbox)
    }

    /// The network is back: whatever failed for want of it loads again.
    func connectionRestored() async {
        outbox.retryNow()
        async let lists: Void = sessions.refreshLoaded()
        async let environments: Void? = environments.environments.error == nil ? nil : environments.environments.refresh()
        async let models: Void? = catalogue.answer.error == nil ? nil : catalogue.answer.refresh()
        async let keys: Void? = modelKeys.error == nil ? nil : modelKeys.refresh()
        async let account: Void? = account.github.error == nil ? nil : account.refresh()
        _ = await (lists, environments, models, keys, account)
    }

    static var outboxDirectory: URL {
        URL.applicationSupportDirectory.appending(path: "Outbox", directoryHint: .isDirectory)
    }
}

#if DEBUG
extension AppModel {
    /// The app on a sample account, with no network and nothing kept.
    static func sample(_ service: SampleService) -> AppModel {
        AppModel(
            service: service, outboxDirectory: .temporaryDirectory.appending(path: "sample-outbox-\(UUID().uuidString)"),
            fetchAvatar: { _ in Sample.avatarBytes() })
    }
}
#endif

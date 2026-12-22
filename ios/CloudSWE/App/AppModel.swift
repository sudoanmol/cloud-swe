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
    let repositories: RepositoriesStore
    /// The search tab's text, held here because the field belongs to the tab bar, not to the search screen.
    let search: SearchModel
    let outbox: Outbox
    /// One for the app, so a new chat's draft, its choices and a creation in flight outlive the sheet closing.
    let newChat: NewChatModel

    @ObservationIgnored private var chats: [SessionID: ChatModel] = [:]

    init(
        auth: any Authenticating, service: any CloudService, outboxDirectory: URL = AppModel.outboxDirectory,
        kept: KeptAnswers = .none,
        fetchAvatar: @escaping AccountStore.AvatarFetch = AccountStore.fetchOverNetwork
    ) {
        self.service = service
        sessions = SessionListStore(service: service, kept: kept)
        requests = InboxRequests(service: service, sessions: sessions)
        environments = EnvironmentStore(service: service, kept: kept)
        catalogue = ModelCatalogue(service: service, kept: kept)
        modelKeys = ModelKeyStore(service: service, kept: kept)
        account = AccountStore(service: service, kept: kept, fetchAvatar: fetchAvatar)
        repositories = RepositoriesStore(service: service)
        search = SearchModel(store: sessions)
        outbox = Outbox(service: service, directory: outboxDirectory)
        newChat = NewChatModel(
            environments: environments, catalogue: catalogue, modelKeys: modelKeys, sessions: sessions, outbox: outbox,
            drafts: drafts)
        // An explicit sign-out also forgets what this phone kept of the account; a refused token does not, so the
        // messages it left unsent go out after the next sign-in.
        let readState = readState
        let outbox = outbox
        self.auth = ExplicitSignOut(wrapping: auth) {
            // Stopped first, so no worker in backoff sends the dropped messages under the next sign-in's token.
            outbox.discardAll()
            try? FileManager.default.removeItem(at: outboxDirectory)
            readState.reset()
        }
        navigator.follow(newChat)
        sessions.openChatSessions = { [weak self] in self?.chats.values.compactMap { $0.store?.session } ?? [] }
        // A message refused with no one waiting, such as one sent again below, goes back to its chat's composer.
        outbox.onReturned = { [weak self] returned in self?.chat(returned.session).composer.giveBack(returned) }
        // Requests the last run of the app left unanswered are sent again, under their saved operation IDs.
        outbox.resume()
    }

    /// The chat's model, made the first time the chat is opened.
    func chat(_ id: SessionID) -> ChatModel {
        if let chat = chats[id] { return chat }
        let chat = ChatModel(
            id: id, service: service, catalogue: catalogue, sessions: sessions, outbox: outbox, drafts: drafts)
        chats[id] = chat
        return chat
    }

    /// A chat this phone just created, whose conversation the creation's answer named: no fetch before its store.
    func chat(created session: Session) -> ChatModel {
        let chat = chat(session.id)
        chat.open(created: session)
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
        await sessions.refreshLoaded(ifOlderThan: SessionListStore.foregroundRefreshAfter)
    }

    /// The network is back: whatever failed for want of it loads again.
    func connectionRestored() async {
        outbox.retryNow()
        async let lists: Void = sessions.refreshLoaded()
        async let environments: Void = reload(environments.environments)
        async let models: Void = reloadModels()
        async let keys: Void = reloadKeys()
        async let account: Void = reloadAccount()
        _ = await (lists, environments, models, keys, account)
    }

    private func reload<Row: Identifiable & Sendable & Equatable>(_ list: RemoteList<Row>) async {
        if list.error != nil { await list.refresh() }
    }

    private func reloadAccount() async {
        if account.error != nil { await account.refresh() }
    }

    private func reloadModels() async {
        if catalogue.error != nil { await catalogue.refresh() }
    }

    private func reloadKeys() async {
        if modelKeys.error != nil { await modelKeys.refresh() }
    }

    static var outboxDirectory: URL {
        URL.applicationSupportDirectory.appending(path: "Outbox", directoryHint: .isDirectory)
    }
}

/// The sign-out Settings offers: it forgets the account's local leftovers first, then signs out. The sign-out a refused
/// token causes goes to the real `Authenticating` and skips this.
private final class ExplicitSignOut: Authenticating {
    private let inner: any Authenticating
    private let forget: () -> Void

    init(wrapping inner: any Authenticating, forget: @escaping () -> Void) {
        self.inner = inner
        self.forget = forget
    }

    var isSignedIn: Bool { inner.isSignedIn }

    func signIn() async throws { try await inner.signIn() }

    func signOut() {
        inner.signOut()
        forget()
    }
}

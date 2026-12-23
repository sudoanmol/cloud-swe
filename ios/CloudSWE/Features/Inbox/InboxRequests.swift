import Foundation
import Observation

/// One card of the inbox: a question or a secret request that waits on the user, with its chat's row.
nonisolated struct InboxItem: Identifiable, Hashable, Sendable {
    enum Request: Identifiable, Hashable, Sendable {
        case question(Question)
        case secret(SecretRequest)

        var id: String {
            switch self {
            case .question(let question): question.id.rawValue
            case .secret(let secret): secret.id.rawValue
            }
        }

        var createdAt: Date {
            switch self {
            case .question(let question): question.createdAt
            case .secret(let secret): secret.createdAt
            }
        }
    }

    let session: SessionSummary
    let request: Request

    var id: String { request.id }
}

nonisolated extension Session {
    /// The questions and secret requests still waiting on the user, which `SessionSummary.openRequests` counts.
    var pendingRequests: [InboxItem.Request] {
        questions.filter { $0.state == .pending }.map(InboxItem.Request.question)
            + secretRequests.filter { $0.state.known == .pending }.map(InboxItem.Request.secret)
    }
}

/// Every question and secret request waiting on the person, across all their chats: the Inbox's `Needs you` cards and
/// the tab badge. It is also the one place each chat's `RequestsModel` lives, so a draft or an answer on its way
/// outlives leaving the chat.
///
/// A refresh pages through the whole chat list for the chats with open requests, then reads each of those sessions
/// (`GET /v1/sessions/:id` never wakes a sandbox). It runs at launch, on pull and after an answer, and when the app
/// becomes active or the Inbox opens if the cards are older than `refreshAfter`; nothing polls. A chat that is open
/// feeds in what its stream says (`note`), so a new request counts at once.
@Observable
final class InboxRequests {
    /// A chat's requests as something newer than a fetch in flight knows them.
    private struct Override {
        let stamp: Int
        let items: [InboxItem]
    }

    /// How many pages of chats a refresh reads: a bound, not a limit anyone should reach.
    static let maxPages = 20
    /// Cards younger than this are left as they are when the app comes back or the Inbox opens. A refresh costs a
    /// request per page of chats and one per waiting chat, and in between the open chat's stream, answers and archives
    /// keep the cards current. Pull to refresh always reads them again.
    static let refreshAfter: TimeInterval = 30

    private(set) var state: Loadable<[InboxItem]> = .loading
    /// Why the newest refresh failed while cards were showing.
    private(set) var failure: ServiceError?
    /// When the cards on screen were read.
    @ObservationIgnored private var loadedAt: Date?

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let sessions: SessionListStore
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
    /// Refreshes are numbered as they start, so an older answer never replaces a newer one.
    @ObservationIgnored private var started = 0
    @ObservationIgnored private var applied = 0
    @ObservationIgnored private var inFlight = 0
    /// The refresh the app and the Inbox share. It is this object's own, so a screen that goes away cancels nothing.
    @ObservationIgnored private var shared: Task<Void, Never>?
    @ObservationIgnored private var overrides: [SessionID: Override] = [:]
    @ObservationIgnored private var models: [SessionID: RequestsModel] = [:]

    init(
        service: any CloudService, sessions: SessionListStore,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.service = service
        self.sessions = sessions
        self.sleep = sleep
        sessions.archivedChanged = { [weak self] id, isArchived in self?.chat(id, isArchived: isArchived) }
    }

    /// The cards, newest first. Empty until the first refresh answers.
    var items: [InboxItem] { state.value ?? [] }

    /// The tab badge and the `Needs you` count. Until the first refresh answers, the chat list's own counts stand in.
    var count: Int { state.value?.count ?? sessions.openRequestCount }

    // MARK: Refresh

    /// Reads the cards again unless they were read less than `age` ago or a shared refresh is already on its way. The
    /// read outlives its caller, so the one told to leave it alone still gets its answer (`RemoteList` does the same).
    func refresh(ifOlderThan age: TimeInterval) async {
        guard shared == nil else { return }
        if let loadedAt, sessions.now().timeIntervalSince(loadedAt) < age { return }
        let read = Task { await refresh() }
        shared = read
        await read.value
        shared = nil
    }

    func refresh() async {
        started += 1
        let ticket = started
        inFlight += 1
        defer { inFlight -= 1 }
        do {
            let waiting = try await chatsWithRequests()
            try Task.checkCancellation()
            let found = try await requests(of: waiting)
            guard ticket > applied else { return }
            applied = ticket
            land(found, ticket: ticket)
            loadedAt = sessions.now()
            failure = nil
        } catch is CancellationError {
        } catch {
            guard ticket > applied else { return }
            let error = ServiceError(thrown: error)
            if state.value == nil { state = .failed(error) } else { failure = error }
        }
    }

    /// Every chat of the main list that has open requests, read page by page to the end.
    private func chatsWithRequests() async throws -> [SessionSummary] {
        var waiting: [SessionSummary] = []
        var cursor: Cursor?
        for _ in 0..<Self.maxPages {
            let page = try await service.sessions(archived: false, after: cursor)
            waiting += page.sessions.filter(\.needsYou)
            guard let next = page.nextCursor else { break }
            cursor = next
        }
        return waiting
    }

    /// Each waiting chat's pending requests. A chat deleted since the list was read has none; any other failure fails
    /// the refresh, so a card is never missing without a word.
    private func requests(of chats: [SessionSummary]) async throws -> [InboxItem] {
        let service = service
        return try await withThrowingTaskGroup(of: [InboxItem].self) { group in
            for chat in chats {
                group.addTask {
                    do {
                        return try await service.session(chat.id).pendingRequests.map { InboxItem(session: chat, request: $0) }
                    } catch let error as ServiceError where error.code == .sessionNotFound {
                        return []
                    }
                }
            }
            var items: [InboxItem] = []
            for try await found in group { items += found }
            return items
        }
    }

    /// Puts a fetch's cards on screen, except where a chat's own stream or an answer knows better than it can.
    private func land(_ fetched: [InboxItem], ticket: Int) {
        var items = fetched
        for (session, newer) in overrides where newer.stamp >= ticket {
            items.removeAll { $0.session.id == session }
            items += newer.items
        }
        overrides = overrides.filter { $0.value.stamp >= ticket }
        state = .loaded(Self.newestFirst(items))
        syncChatRows(from: items)
    }

    // MARK: What the app learns on its own

    /// An open chat's stream says which requests it has now.
    func note(_ session: Session) {
        let pending = session.pendingRequests
        let held = items.filter { $0.session.id == session.id }
        guard Set(held.map(\.id)) != Set(pending.map(\.id)) else { return }
        guard let row = held.first?.session ?? sessions.chats.rows.first(where: { $0.id == session.id }) else {
            // A chat the lists don't hold: the next refresh finds its row.
            if !pending.isEmpty, inFlight == 0 { Task { await refresh() } }
            return
        }
        set(pending.map { InboxItem(session: row, request: $0) }, in: session.id)
    }

    /// A chat left the main list for Archived, and its cards and their count go with it; or it is back, and a refresh
    /// finds what it still waits on.
    private func chat(_ id: SessionID, isArchived: Bool) {
        if isArchived {
            set([], in: id)
        } else {
            Task { await refresh() }
        }
    }

    /// The server took an answer or a decline.
    func settle(_ request: String, in session: SessionID) {
        set(items.filter { $0.session.id == session && $0.id != request }, in: session)
        Task { await refresh() }
    }

    private func set(_ items: [InboxItem], in session: SessionID) {
        overrides[session] = Override(stamp: started, items: items)
        guard case .loaded(var all) = state else { return }
        all.removeAll { $0.session.id == session }
        all += items
        state = .loaded(Self.newestFirst(all))
        syncChatRows(from: all)
    }

    /// The chat list's rows count what is open in each chat; keep them in step with what is known now.
    private func syncChatRows(from items: [InboxItem]) {
        let open = Dictionary(grouping: items, by: \.session.id).mapValues(\.count)
        sessions.chats.apply { rows, _ in
            for index in rows.indices { rows[index].openRequests = open[rows[index].id] ?? 0 }
        }
    }

    private static func newestFirst(_ items: [InboxItem]) -> [InboxItem] {
        items.sorted { ($0.request.createdAt, $1.id) > ($1.request.createdAt, $0.id) }
    }

    // MARK: Each chat's request model

    /// The chat's `RequestsModel`, made the first time the chat's dock needs it.
    func model(for session: SessionID) -> RequestsModel {
        if let held = models[session] { return held }
        let model = RequestsModel(sessionID: session, service: service, sleep: sleep) { [weak self] request in
            self?.settle(request, in: session)
        }
        models[session] = model
        return model
    }
}

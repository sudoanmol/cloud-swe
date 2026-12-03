import Foundation
import Observation

/// The chips above the chat list. `Archived` is not one of them: it shows `SessionListStore.archived`.
nonisolated enum ChatFilter: Hashable, Sendable, CaseIterable {
    case all, running, needsYou
}

/// One headed group of the chat list, in the order the board draws them.
nonisolated struct ChatSection: Identifiable, Hashable, Sendable {
    enum Kind: Hashable, Sendable, CaseIterable {
        /// Running, or waiting on the user.
        case active
        case today, earlier
    }

    let kind: Kind
    let chats: [SessionSummary]

    var id: Kind { kind }

    /// Groups rows that are already in list order. Empty groups are left out.
    static func group(_ chats: [SessionSummary], now: Date, calendar: Calendar) -> [ChatSection] {
        let grouped = Dictionary(grouping: chats) { chat -> Kind in
            if chat.isActive { return .active }
            return calendar.isDate(chat.updatedAt, inSameDayAs: now) ? .today : .earlier
        }
        return Kind.allCases.compactMap { kind in grouped[kind].map { ChatSection(kind: kind, chats: $0) } }
    }
}

/// One card of the inbox: a question or a secret request that waits on the user, with its chat's row.
nonisolated struct InboxItem: Identifiable, Hashable, Sendable {
    enum Request: Hashable, Sendable {
        case question(Question)
        case secret(SecretRequest)
    }

    var session: SessionSummary
    let request: Request

    var id: String {
        switch request {
        case .question(let question): question.id.rawValue
        case .secret(let secret): secret.id.rawValue
        }
    }

    var createdAt: Date {
        switch request {
        case .question(let question): question.createdAt
        case .secret(let secret): secret.createdAt
        }
    }
}

/// The results of one search. A new query makes a new one.
final class SessionSearch {
    let query: String
    let results: RemoteList<SearchSessionsResponse.Result>

    init(query: String, results: RemoteList<SearchSessionsResponse.Result>) {
        self.query = query
        self.results = results
    }
}

/// The account's chats as the Inbox, Chats and Search tabs show them. Every list loads when a screen asks, and every
/// mutation changes the held rows from the server's answer. Nothing polls.
@Observable
final class SessionListStore {
    /// The main list, newest activity first.
    let chats: RemoteList<SessionSummary>
    /// The archived list, most recently archived first.
    let archived: RemoteList<SessionSummary>
    /// The questions and secret requests waiting in the chats loaded into `chats`, newest first. Its refresh refreshes
    /// `chats` first.
    let inbox: RemoteList<InboxItem>
    /// The results of the newest query that has answered. They stay on screen while the next query is on its way.
    private(set) var searchResults: SessionSearch?
    private var pendingSearch: SessionSearch?

    /// The clock rows are dated against. Screens read it for ages such as `2m`, so sample data never ages.
    let now: @MainActor () -> Date

    private let service: any CloudService
    @ObservationIgnored private var searching: Task<Void, Never>?

    init(service: any CloudService, now: @escaping @MainActor () -> Date = { .now }) {
        self.service = service
        self.now = now
        let chats = RemoteList<SessionSummary>(now: now) { cursor in
            let page = try await service.sessions(ListSessionsQuery(cursor: cursor))
            return (page.sessions, page.nextCursor)
        }
        self.chats = chats
        archived = RemoteList(now: now) { cursor in
            let page = try await service.sessions(ListSessionsQuery(cursor: cursor, archived: true))
            return (page.sessions, page.nextCursor)
        }
        inbox = RemoteList(now: now) { _ in
            await chats.refresh()
            try Task.checkCancellation()
            if let error = chats.error { throw error }
            return (try await waitingRequests(of: chats.rows.filter(\.needsYou), from: service), nil)
        }
    }

    // MARK: Chats

    /// The `Running` chip's count, over the chats loaded so far.
    var runningCount: Int { chats(matching: .running).count }

    func chats(matching filter: ChatFilter) -> [SessionSummary] {
        switch filter {
        case .all: chats.rows
        case .running: chats.rows.filter(\.isRunning)
        case .needsYou: chats.rows.filter(\.needsYou)
        }
    }

    func chatSections(_ filter: ChatFilter = .all) -> [ChatSection] {
        ChatSection.group(chats(matching: filter), now: now(), calendar: .current)
    }

    // MARK: Inbox

    /// The tab badge and the `Needs you` count: every open request of the chats loaded so far.
    var openRequestCount: Int { chats.rows.reduce(0) { $0 + $1.openRequests } }

    /// The inbox's `Updates`: chats whose last run finished or failed and that wait on nothing.
    var updates: [SessionSummary] {
        chats.rows.filter { chat in
            guard !chat.needsYou else { return false }
            return switch chat.run {
            case .completed, .failed: true
            default: false
            }
        }
    }

    /// Answers or declines a question from its inbox card.
    func answerQuestion(_ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest) async throws {
        _ = try await service.answerQuestion(id, in: session, request)
        settle(id.rawValue, in: session)
    }

    /// Saves or declines a requested secret from its inbox card. The value passes through and is not kept.
    func answerSecretRequest(_ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest) async throws {
        _ = try await service.answerSecretRequest(id, in: session, request)
        settle(id.rawValue, in: session)
    }

    private func settle(_ request: String, in session: SessionID) {
        guard inbox.rows.contains(where: { $0.id == request }) else { return }
        let open = heldRow(session).map { max(0, $0.openRequests - 1) }
        inbox.apply { items, _ in items.removeAll { $0.id == request } }
        if let open { updateRows(of: session) { $0.with(openRequests: open) } }
    }

    // MARK: Search

    /// A query is out and has not answered yet.
    var isSearching: Bool { pendingSearch != nil }

    /// Searches every chat, archived ones too. A newer query cancels the one in flight, whose results never show. A
    /// blank query clears the results.
    func search(_ text: String) async {
        searching?.cancel()
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            pendingSearch = nil
            searchResults = nil
            return
        }
        let service = service
        let next = SessionSearch(
            query: query,
            results: RemoteList(now: now) { cursor in
                let page = try await service.searchSessions(SearchSessionsQuery(query: query, cursor: cursor))
                return (page.results, page.nextCursor)
            })
        pendingSearch = next
        let task = Task {
            await next.results.refresh()
            guard !Task.isCancelled else { return }
            searchResults = next
        }
        searching = task
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        if pendingSearch === next { pendingSearch = nil }
    }

    // MARK: Mutations

    /// The server trims the title and refuses a blank one or one over `SessionLimits.title`.
    func rename(_ id: SessionID, to title: String) async throws {
        let session = try await service.updateSession(id, UpdateSessionRequest(title: title))
        updateRows(of: id) { $0.updated(from: session) }
    }

    func archive(_ id: SessionID) async throws {
        let session = try await service.archiveSession(id)
        let row = heldRow(id)?.updated(from: session)
        updateRows(of: id) { $0.updated(from: session) }
        chats.apply { rows, _ in rows.removeAll { $0.id == id } }
        inbox.apply { items, _ in items.removeAll { $0.session.id == id } }
        guard let row else { return }
        archived.apply { rows, isComplete in
            rows.place(row, isComplete: isComplete) { ($0.archivedAt ?? .distantPast) > ($1.archivedAt ?? .distantPast) }
        }
    }

    func unarchive(_ id: SessionID) async throws {
        let session = try await service.unarchiveSession(id)
        let row = heldRow(id)?.updated(from: session)
        updateRows(of: id) { $0.updated(from: session) }
        archived.apply { rows, _ in rows.removeAll { $0.id == id } }
        guard let row else { return }
        chats.apply { rows, isComplete in
            rows.place(row, isComplete: isComplete) { $0.updatedAt > $1.updatedAt }
        }
    }

    /// The row of a chat, from whichever list holds it.
    private func heldRow(_ id: SessionID) -> SessionSummary? {
        chats.rows.first { $0.id == id }
            ?? archived.rows.first { $0.id == id }
            ?? searchResults?.results.rows.first { $0.id == id }?.session
    }

    /// Rewrites every held copy of a chat's row. `change` must be safe to run twice (`RemoteList.Edit`).
    private func updateRows(of id: SessionID, _ change: @escaping (SessionSummary) -> SessionSummary) {
        for list in [chats, archived] {
            list.apply { rows, _ in rows = rows.map { $0.id == id ? change($0) : $0 } }
        }
        for search in [searchResults, pendingSearch] {
            search?.results.apply { results, _ in
                results = results.map { $0.id == id ? .init(session: change($0.session), match: $0.match) : $0 }
            }
        }
        inbox.apply { items, _ in
            for index in items.indices where items[index].session.id == id {
                items[index].session = change(items[index].session)
            }
        }
    }
}

/// Each waiting chat's pending requests, read from its session.
private func waitingRequests(of rows: [SessionSummary], from service: any CloudService) async throws -> [InboxItem] {
    try await withThrowingTaskGroup { group in
        for row in rows {
            group.addTask { (row, try await service.session(row.id)) }
        }
        var items: [InboxItem] = []
        for try await (row, session) in group {
            items += session.pendingRequests.map { InboxItem(session: row, request: $0) }
        }
        return items.sorted { ($0.createdAt, $1.id) > ($1.createdAt, $0.id) }
    }
}

nonisolated extension SearchSessionsResponse.Result: Identifiable {
    var id: SessionID { session.id }
}

nonisolated extension Session {
    /// The questions and secret requests still waiting on the user, which `SessionSummary.openRequests` counts.
    var pendingRequests: [InboxItem.Request] {
        questions.filter { $0.state == .pending }.map(InboxItem.Request.question)
            + secretRequests.filter { $0.state.known == .pending }.map(InboxItem.Request.secret)
    }
}

nonisolated extension SessionSummary {
    /// The agent is working: running, stopping or waiting out a retry.
    var isRunning: Bool {
        switch run {
        case .running, .cancelling, .retrying: true
        default: false
        }
    }

    var needsYou: Bool { openRequests > 0 }

    /// Listed under `Active`.
    var isActive: Bool { isRunning || needsYou }

    /// For an archived chat, the days left before the server deletes it, rounded up: 1 reads "Deleted tomorrow".
    func daysUntilDeletion(now: Date) -> Int? {
        guard let archivedAt else { return nil }
        let day: TimeInterval = 86_400
        let left = archivedAt.addingTimeInterval(Double(SessionLimits.archiveRetentionDays) * day).timeIntervalSince(now)
        return max(0, Int((left / day).rounded(.up)))
    }

    /// This row after the server answered with `session`. A session carries no preview or repository name, so the row
    /// keeps its own.
    func updated(from session: Session) -> SessionSummary {
        SessionSummary(
            id: id, title: session.title, preview: preview, run: session.run,
            openRequests: session.pendingRequests.count, activeConversationId: session.activeConversationId,
            baseRepo: baseRepo, archivedAt: session.archivedAt, createdAt: session.createdAt,
            updatedAt: session.updatedAt)
    }

    fileprivate func with(openRequests: Int) -> SessionSummary {
        SessionSummary(
            id: id, title: title, preview: preview, run: run, openRequests: openRequests,
            activeConversationId: activeConversationId, baseRepo: baseRepo, archivedAt: archivedAt,
            createdAt: createdAt, updatedAt: updatedAt)
    }
}

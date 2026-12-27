import Foundation
import Observation

/// The results of one search. A new query makes a new one.
struct SessionSearch {
    let query: String
    let results: RemoteList<SearchSessionsResponse.Result>
}

/// The account's chats as the Inbox, Chats and Search tabs show them. Every list loads when a screen asks, and every
/// mutation changes the held rows from the server's answer. Nothing polls.
@Observable
final class SessionListStore {
    /// The main list, newest activity first.
    let chats: RemoteList<SessionSummary>
    /// The archived list, most recently archived first.
    let archived: RemoteList<SessionSummary>
    /// The results of the newest query that has answered. They stay on screen while the next query is on its way.
    private(set) var searchResults: SessionSearch?
    private var pendingSearch: SessionSearch?

    /// The clock rows are dated against. Screens read it for ages such as `2m`, so sample data never ages.
    let now: @MainActor () -> Date

    private let service: any CloudService
    @ObservationIgnored private var sections: [ChatFilter: (rows: [SessionSummary], day: Date, made: [ChatSection])] = [:]
    /// The sessions the app's open chats already know, which can be newer than a row the list last fetched. Set by the
    /// app model; nothing reads it until a screen asks for `foldOpenChats()`.
    @ObservationIgnored var openChatSessions: @MainActor () -> [Session] = { [] }
    /// Told when a chat leaves the main list for Archived (true) or is back in it (false), so the Inbox's cards, which
    /// count only chats in the main list, follow at once. Set by `InboxRequests`.
    @ObservationIgnored var archivedChanged: @MainActor (SessionID, _ isArchived: Bool) -> Void = { _, _ in }

    /// How many rows of Chats are kept on the phone for the next launch: one page, as the server sends it.
    static let keptRows = 50

    init(
        service: any CloudService, kept: KeptAnswers = .none, now: @escaping @MainActor () -> Date = { .now }
    ) {
        self.service = service
        self.now = now
        chats = RemoteList(
            now: now, keep: { kept.write(Array($0.prefix(Self.keptRows)), as: .chats) },
            follows: { $0.updatedAt <= $1.updatedAt }, kept: kept.read(.chats)
        ) { cursor in
            let page = try await service.sessions(archived: false, after: cursor)
            return (page.sessions, page.nextCursor)
        }
        archived = RemoteList(now: now, follows: { $0.shelvedAt <= $1.shelvedAt }) { cursor in
            let page = try await service.sessions(archived: true, after: cursor)
            return (page.sessions, page.nextCursor)
        }
    }

    // MARK: Staying current

    /// A list that is already up is left alone for this long when the app comes back to the foreground or a tab shows
    /// it again.
    static let foregroundRefreshAfter: TimeInterval = 5
    /// The same wait when a chat closes. Shorter, because that chat's own row has usually just changed: only a list
    /// read within the last second, such as by the screen the person lands on, is left alone.
    static let chatClosedRefreshAfter: TimeInterval = 1

    /// Refreshes what the person has looked at, after coming back from a chat or to the app. The open chats' own newer
    /// state shows first, so a row never goes back to an older run state while the answer is on its way. With
    /// `age`, a list fetched more recently than that is left as it is.
    func refreshLoaded(ifOlderThan age: TimeInterval = 0) async {
        foldOpenChats()
        async let main: Void = chats.refresh(ifOlderThan: age)
        // Archived is read only once it has been opened.
        async let shelf: Void? = archived.state.value == nil ? nil : archived.refresh(ifOlderThan: age)
        async let found: Void? = searchResults?.results.refresh(ifOlderThan: age)
        _ = await (main, shelf, found)
        foldOpenChats()
    }

    /// Shows the state the open chats already know on their rows, when it is newer than the row's.
    func foldOpenChats() {
        for session in openChatSessions() { fold(session) }
    }

    /// Puts what an open chat knows of itself on its row, when that is newer. A chat that was archived or unarchived
    /// since the row was fetched is left to the next fetch. The same check guards the edit itself: a list replays it
    /// onto a fetch that was on its way, whose row may be newer than this session.
    func fold(_ session: Session) {
        guard let row = heldRow(session.id), session.isNewer(than: row) else { return }
        updateRows(of: session.id) { if session.isNewer(than: $0) { $0.update(from: session) } }
        chats.apply { rows, _ in rows.sort { $0.updatedAt > $1.updatedAt } }
    }

    // MARK: Chats

    /// The `Running` chip's count, over the chats loaded so far.
    var runningCount: Int { chats(matching: .running).count }

    func chats(matching filter: ChatFilter) -> [SessionSummary] {
        switch filter {
        case .all: chats.rows
        case .running: chats.rows.filter(\.isRunning)
        case .needsYou: chats.rows.filter(\.needsYou)
        case .archived: archived.rows
        }
    }

    /// Worked out once per change of the rows, not on every draw of the list, and per day, since a chat moves from
    /// `Today` to `Earlier` at midnight.
    func chatSections(_ filter: ChatFilter = .all) -> [ChatSection] {
        let calendar = Calendar.current
        let day = calendar.startOfDay(for: now())
        if let held = sections[filter], held.day == day, held.rows == chats.rows { return held.made }
        let made = ChatSection.group(chats(matching: filter), now: now(), calendar: calendar)
        sections[filter] = (chats.rows, day, made)
        return made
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

    // MARK: Search

    /// A query is out and has not answered yet.
    var isSearching: Bool { pendingSearch != nil }

    /// Searches every chat, archived ones too. The results of a query a newer one replaced never show. An empty query
    /// clears the results.
    func search(_ query: String) async {
        guard !query.isEmpty else {
            pendingSearch = nil
            searchResults = nil
            return
        }
        let results = RemoteList(now: now) { [service] cursor in
            let page = try await service.searchSessions(query, after: cursor)
            return (page.results, page.nextCursor)
        }
        pendingSearch = SessionSearch(query: query, results: results)
        await results.refresh()
        guard pendingSearch?.results === results else { return }
        if !Task.isCancelled { searchResults = pendingSearch }
        pendingSearch = nil
    }

    // MARK: Mutations

    /// Renames at once and puts the old title back when the server refuses. The server trims the title and refuses a
    /// blank one or one over `SessionLimits.title`.
    func rename(_ id: SessionID, to title: String) async throws {
        let before = heldRow(id)?.title
        updateRows(of: id) { $0.title = title }
        do {
            let session = try await service.updateSession(id, UpdateSessionRequest(title: title))
            updateRows(of: id) { $0.update(from: session) }
        } catch {
            updateRows(of: id) { $0.title = before }
            throw error
        }
    }

    /// Moves the chat to Archived at once and back when the server refuses. Its Inbox cards go at once too, and again
    /// once the server agrees, in case a refresh brought them back meanwhile.
    func archive(_ id: SessionID) async throws {
        archivedChanged(id, true)
        do {
            try await move(id, archivedAt: now(), service.archiveSession)
            archivedChanged(id, true)
        } catch {
            archivedChanged(id, false)
            throw error
        }
    }

    /// Moves the chat back to Chats at once, and to Archived again when the server refuses. Its Inbox cards come back
    /// once the server agrees: a list read before then would still leave the chat out.
    func unarchive(_ id: SessionID) async throws {
        try await move(id, archivedAt: nil, service.unarchiveSession)
        archivedChanged(id, false)
    }

    /// Shows the chat in the other list, and puts it back when `change` is refused. A chat already there stays as it is.
    private func move(
        _ id: SessionID, archivedAt: Date?, _ change: (SessionID) async throws -> Session
    ) async throws {
        let before = heldRow(id)
        let isMoving = (before?.archivedAt == nil) != (archivedAt == nil)
        if var row = before, isMoving {
            row.archivedAt = archivedAt
            place(row)
        }
        do {
            let session = try await change(id)
            if var row = heldRow(id) ?? before {
                row.update(from: session)
                place(row)
            } else if archivedAt == nil {
                // No list held the chat (Archived was never opened): read Chats again so it shows there.
                await chats.refresh()
            }
        } catch {
            if let before, isMoving { place(before) }
            throw error
        }
    }

    /// Puts a chat's row in the list it belongs to and takes it out of the other, wherever else it is held.
    private func place(_ row: SessionSummary) {
        updateRows(of: row.id) { $0 = row }
        let (from, to) = row.archivedAt == nil ? (archived, chats) : (chats, archived)
        from.apply { rows, _ in rows.removeAll { $0.id == row.id } }
        to.apply { rows, isComplete in
            rows.place(row, isComplete: isComplete) {
                row.archivedAt == nil ? $0.updatedAt > $1.updatedAt : $0.shelvedAt > $1.shelvedAt
            }
        }
    }

    /// The row of a chat, from whichever list holds it.
    private func heldRow(_ id: SessionID) -> SessionSummary? {
        chats.rows.first { $0.id == id }
            ?? archived.rows.first { $0.id == id }
            ?? searchResults?.results.rows.first { $0.id == id }?.session
    }

    /// Rewrites every held copy of a chat's row. `change` must be safe to run twice (`RemoteList.Edit`).
    private func updateRows(of id: SessionID, _ change: @escaping (inout SessionSummary) -> Void) {
        for list in [chats, archived] {
            list.apply { rows, _ in
                if let index = rows.firstIndex(where: { $0.id == id }) { change(&rows[index]) }
            }
        }
        for search in [searchResults, pendingSearch] {
            search?.results.apply { results, _ in
                if let index = results.firstIndex(where: { $0.id == id }) { change(&results[index].session) }
            }
        }
    }
}

nonisolated extension SearchSessionsResponse.Result: Identifiable {
    var id: SessionID { session.id }
}

nonisolated extension Session {
    /// At least as new as the row, and on the same side of Archived: what an open chat knows may replace it.
    fileprivate func isNewer(than row: SessionSummary) -> Bool {
        updatedAt >= row.updatedAt && (archivedAt == nil) == (row.archivedAt == nil)
    }
}

nonisolated extension SessionSummary {
    /// The agent is working: running, stopping or waiting out a retry.
    var isRunning: Bool {
        switch run {
        case .running, .cancelling, .retrying, .waiting: true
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

    /// Takes what the server answered with. A session carries no preview or repository name, so the row keeps its own.
    mutating func update(from session: Session) {
        title = session.title
        run = session.run
        openRequests = session.pendingRequests.count
        activeConversationId = session.activeConversationId
        archivedAt = session.archivedAt
        updatedAt = session.updatedAt
    }

    /// Archived's order.
    fileprivate var shelvedAt: Date { archivedAt ?? .distantPast }
}

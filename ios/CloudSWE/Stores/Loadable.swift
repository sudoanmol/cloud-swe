import Foundation
import Observation

/// Something read from the server, as a screen shows it.
nonisolated enum Loadable<Value> {
    case loading
    case loaded(Value)
    case failed(ServiceError)

    var value: Value? { if case .loaded(let value) = self { value } else { nil } }
}

nonisolated extension Loadable: Equatable where Value: Equatable {}
nonisolated extension Loadable: Sendable where Value: Sendable {}

/// Stale-while-revalidate state: a refresh failure can only coexist with a loaded value, never with `.loading` or
/// another `.failed`.
nonisolated enum Refreshable<Value> {
    case loading
    case loaded(Value, refreshFailure: ServiceError? = nil)
    case failed(ServiceError)

    var value: Value? { if case .loaded(let value, _) = self { value } else { nil } }
    var loadable: Loadable<Value> {
        switch self {
        case .loading: .loading
        case .loaded(let value, _): .loaded(value)
        case .failed(let error): .failed(error)
        }
    }
    var refreshFailure: ServiceError? {
        if case .loaded(_, let failure) = self { failure } else { nil }
    }
    var error: ServiceError? {
        switch self {
        case .loading: nil
        case .loaded(_, let failure): failure
        case .failed(let error): error
        }
    }
}

nonisolated extension Refreshable: Equatable where Value: Equatable {}
nonisolated extension Refreshable: Sendable where Value: Sendable {}

nonisolated extension ServiceError {
    /// What a store keeps of a thrown error. A `CloudService` throws only `ServiceError`, or `CancellationError`, which
    /// a store handles first; anything else counts as an unreadable answer.
    init(thrown error: any Error) {
        self = error as? ServiceError ?? .badAnswer(status: 0)
    }
}

/// A list read from the server and held for the screens that show it. It fetches only when asked: on open, on pull to
/// refresh and for the next page.
///
/// A failed fetch never takes rows away. With rows on screen the error goes in `failure`; without any, `state` is
/// `.failed`. A cancelled fetch changes nothing, and so does an answer with the rows already showing.
@Observable
final class RemoteList<Row: Identifiable & Sendable & Equatable> {
    typealias Page = (rows: [Row], next: Cursor?)
    /// A change the server confirmed. `isComplete` says the list holds its last page. It may run more than once on the
    /// same rows, so running it twice must give what running it once gives.
    typealias Edit = (_ rows: inout [Row], _ isComplete: Bool) -> Void

    private enum Freshness: Equatable {
        /// Nothing fetched yet.
        case unloaded
        /// Showing rows kept on the phone: no page follows them, and the first refresh replaces them.
        case kept
        /// Showing rows fetched from the server at this time.
        case fetched(Date)
    }

    private(set) var state: Loadable<[Row]> = .loading
    /// Why the newest fetch failed while rows were showing. Cleared by the next one that succeeds.
    private(set) var failure: ServiceError?
    private var freshness: Freshness = .unloaded
    /// When the first page now on screen was fetched.
    var loadedAt: Date? {
        if case .fetched(let date) = freshness { date } else { nil }
    }
    private(set) var isLoadingMore = false
    /// Counts the changes of `rows`, so a reader can keep what it works out of them until they change.
    private(set) var rowsChanges = 0
    /// Where the next page starts. Nil when the list holds its last page.
    private(set) var nextCursor: Cursor?

    private let fetch: @MainActor (Cursor?) async throws -> Page
    private let now: @MainActor () -> Date
    /// True when `row` comes after `last` in the server's order. With it, a refresh keeps the pages loaded after the
    /// first; without it, a refresh replaces the list with the first page.
    private let follows: ((_ row: Row, _ last: Row) -> Bool)?
    /// Called with the rows each time they change, and the rows before, for a store that keeps something of them on
    /// the phone.
    private let keep: (@MainActor (_ rows: [Row], _ before: [Row]?) -> Void)?
    /// Refreshes are numbered as they start, so an older answer never replaces a newer one.
    @ObservationIgnored private var started = 0
    @ObservationIgnored private var applied = 0
    /// Edits made while a fetch is on its way, whose answer may predate them. Emptied when none is.
    @ObservationIgnored private var edits: [Edit] = []
    @ObservationIgnored private var fetching = 0
    /// The refresh screens and app events share. The list owns it, so a screen that goes away mid-read cancels nothing
    /// and the next one to ask is right to leave the read to it.
    @ObservationIgnored private var shared: Task<Void, Never>?
    /// The held rows a refresh kept under its first page without reading them again. The pages read next replace them.
    @ObservationIgnored private var unchecked: Set<Row.ID> = []

    init(
        now: @escaping @MainActor () -> Date, keep: (@MainActor (_ rows: [Row], _ before: [Row]?) -> Void)? = nil,
        follows: ((_ row: Row, _ last: Row) -> Bool)? = nil, kept: [Row]? = nil,
        fetch: @escaping @MainActor (Cursor?) async throws -> Page
    ) {
        self.now = now
        self.keep = keep
        self.follows = follows
        self.fetch = fetch
        if let kept {
            state = .loaded(kept)
            freshness = .kept
        }
    }

    /// The rows on screen; empty while loading and after a failed first load.
    var rows: [Row] { state.value ?? [] }

    var hasMore: Bool { nextCursor != nil }

    /// Why the newest fetch failed, whether or not rows are showing.
    var error: ServiceError? {
        if case .failed(let error) = state { error } else { failure }
    }

    /// The rows on screen are the last good ones: the newest fetch got no answer.
    var isOffline: Bool { state.value != nil && failure == .noAnswer }

    /// Fetches the first page and puts it at the top. With an order (`follows`), the held rows that come after the
    /// page's last row stay on screen under it, so the pages loaded with `loadMore` are still there, and are then read
    /// again from the page's own cursor: a row added among them shows, and one that is gone leaves. A held row the
    /// first page should hold and doesn't is gone from the server's list.
    func refresh() async {
        if case .failed = state { state = .loading }
        started += 1
        let ticket = started
        let mark = beginFetch()
        defer { endFetch() }
        do {
            let page = try await fetch(nil)
            guard ticket > applied else { return }
            applied = ticket
            let kept = keptRows(under: page)
            var rows = page.rows + kept
            replay(since: mark, on: &rows, isComplete: page.next == nil)
            show(rows)
            nextCursor = page.next
            unchecked = Set(kept.map(\.id))
            if failure != nil { failure = nil }
            freshness = .fetched(now())
        } catch is CancellationError {
            return
        } catch {
            guard ticket > applied else { return }
            return fail(ServiceError(thrown: error))
        }
        // A read that fails here leaves the kept rows up: the end of the list reads on from the same cursor.
        while applied == ticket, !unchecked.isEmpty, let cursor = nextCursor {
            guard let page = try? await fetch(cursor), applied == ticket, nextCursor == cursor else { return }
            place(page, since: mark)
        }
    }

    /// Refreshes unless the first page on screen was fetched less than `age` ago or a shared refresh is already on its
    /// way, whose answer is as new as this one's would be. What every screen and app event that isn't the person
    /// asking calls, so two of them at once fetch once. The read is the list's own: the caller going away, as a tab
    /// does when another is picked, doesn't cancel it, so the one that was told to leave the read alone still gets it.
    func refresh(ifOlderThan age: TimeInterval) async {
        guard shared == nil else { return }
        if let loadedAt, now().timeIntervalSince(loadedAt) < age { return }
        let read = Task { await refresh() }
        shared = read
        await read.value
        shared = nil
    }

    /// The held rows that come after a first page, to stay on screen until they are read again. A page with no next
    /// one is the whole list, and rows kept on the phone are no page.
    private func keptRows(under page: Page) -> [Row] {
        guard let follows, freshness != .kept, page.next != nil, let last = page.rows.last, let held = state.value else {
            return []
        }
        let fetched = Set(page.rows.map(\.id))
        return held.filter { !fetched.contains($0.id) && follows($0, last) }
    }

    /// Puts the page read at the list's cursor under the rows read so far. It replaces the kept rows it covers: one it
    /// should hold and doesn't is gone from the server's list, and with no next page every one left is.
    private func place(_ page: Page, since mark: Int) {
        guard case .loaded(var rows) = state else { return }
        let fetched = Set(page.rows.map(\.id))
        let last = page.next == nil ? nil : page.rows.last
        rows.removeAll { row in
            guard unchecked.contains(row.id) else { return false }
            guard !fetched.contains(row.id), let last, let follows else { return true }
            return !follows(row, last)
        }
        let held = Set(rows.map(\.id))
        let end = rows.firstIndex { unchecked.contains($0.id) } ?? rows.endIndex
        rows.insert(contentsOf: page.rows.filter { !held.contains($0.id) }, at: end)
        unchecked = unchecked.subtracting(fetched).intersection(rows.map(\.id))
        replay(since: mark, on: &rows, isComplete: page.next == nil)
        show(rows)
        nextCursor = page.next
        if failure != nil { failure = nil }
    }

    /// Appends the next page. Does nothing while one is already on its way or when there is none. A cursor the server no
    /// longer accepts (`invalid_cursor`) means the list moved on under it, so the list is loaded again from the top.
    func loadMore() async {
        guard !isLoadingMore, state.value != nil, let cursor = nextCursor else { return }
        isLoadingMore = true
        let replaced = applied
        let mark = beginFetch()
        var cursorRefused = false
        do {
            let page = try await fetch(cursor)
            // A refresh replaced the list meanwhile, so this page continues rows that are gone; or the list already
            // read on past this cursor.
            if replaced == applied, nextCursor == cursor { place(page, since: mark) }
        } catch is CancellationError {
        } catch {
            let error = ServiceError(thrown: error)
            if replaced == applied {
                if error.code == .invalidCursor { cursorRefused = true } else { fail(error) }
            }
        }
        endFetch()
        isLoadingMore = false
        if cursorRefused { await refresh() }
    }

    /// Changes the held rows after a mutation, and again whatever a fetch already on its way answers.
    func apply(_ edit: @escaping Edit) {
        if case .loaded(var rows) = state {
            edit(&rows, !hasMore)
            show(rows)
        }
        if fetching > 0 { edits.append(edit) }
    }

    /// Puts the rows on screen when they differ from the ones there, so the same answer redraws nothing.
    private func show(_ rows: [Row]) {
        let before = state.value
        guard before != rows else { return }
        state = .loaded(rows)
        rowsChanges += 1
        keep?(rows, before)
    }

    private func fail(_ error: ServiceError) {
        if state.value == nil { state = .failed(error) } else { failure = error }
    }

    private func beginFetch() -> Int {
        fetching += 1
        return edits.count
    }

    private func endFetch() {
        fetching -= 1
        if fetching == 0 { edits = [] }
    }

    private func replay(since mark: Int, on rows: inout [Row], isComplete: Bool) {
        for edit in edits[mark...] { edit(&rows, isComplete) }
    }
}

nonisolated extension Array where Element: Identifiable {
    /// Puts `element` where the list's order says, replacing the one with its ID. One that belongs after the last row of
    /// an incomplete list is left out: a later page brings it.
    mutating func place(_ element: Element, isComplete: Bool, before: (Element, Element) -> Bool) {
        removeAll { $0.id == element.id }
        if let index = firstIndex(where: { before(element, $0) }) {
            insert(element, at: index)
        } else if isComplete {
            append(element)
        }
    }
}

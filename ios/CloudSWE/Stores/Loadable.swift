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

    private(set) var state: Loadable<[Row]> = .loading
    /// Why the newest fetch failed while rows were showing. Cleared by the next one that succeeds.
    private(set) var failure: ServiceError?
    /// When the first page now on screen was fetched.
    private(set) var loadedAt: Date?
    private(set) var isLoadingMore = false
    /// Counts the changes of `rows`, so a reader can keep what it works out of them until they change.
    private(set) var rowsChanges = 0
    private var nextCursor: Cursor?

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
    @ObservationIgnored private var refreshing = 0
    /// The rows on screen were kept on the phone, not fetched: no page follows them, and the first refresh replaces
    /// them.
    @ObservationIgnored private var showsKept = false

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
            showsKept = true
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
    /// page's last row stay under it with their cursor, so the pages loaded with `loadMore` are still there; a held row
    /// the page should hold and doesn't is gone from the server's list.
    func refresh() async {
        if case .failed = state { state = .loading }
        started += 1
        let ticket = started
        let mark = beginFetch()
        refreshing += 1
        defer {
            refreshing -= 1
            endFetch()
        }
        do {
            let page = try await fetch(nil)
            guard ticket > applied else { return }
            applied = ticket
            var (rows, next) = merged(page)
            replay(since: mark, on: &rows, isComplete: next == nil)
            show(rows)
            nextCursor = next
            showsKept = false
            if failure != nil { failure = nil }
            loadedAt = now()
        } catch is CancellationError {
        } catch {
            guard ticket > applied else { return }
            fail(ServiceError(thrown: error))
        }
    }

    /// Refreshes unless the first page on screen was fetched less than `age` ago or a refresh is already on its way,
    /// whose answer is as new as this one's would be. What every screen and app event that isn't the person asking
    /// calls, so two of them at once fetch once.
    func refresh(ifOlderThan age: TimeInterval) async {
        guard refreshing == 0 else { return }
        if let loadedAt, now().timeIntervalSince(loadedAt) < age { return }
        await refresh()
    }

    /// The first page on top of the held rows that come after it. A page with no next one is the whole list.
    private func merged(_ page: Page) -> Page {
        guard let follows, !showsKept, page.next != nil, let last = page.rows.last, let held = state.value else {
            return page
        }
        let fetched = Set(page.rows.map(\.id))
        let tail = held.filter { !fetched.contains($0.id) && follows($0, last) }
        // Nothing held past the page: the page's own cursor goes on from its last row.
        return tail.isEmpty ? page : (page.rows + tail, nextCursor)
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
            // A refresh replaced the list meanwhile, so this page continues rows that are gone.
            if replaced == applied, case .loaded(var rows) = state {
                let held = Set(rows.map(\.id))
                rows += page.rows.filter { !held.contains($0.id) }
                replay(since: mark, on: &rows, isComplete: page.next == nil)
                show(rows)
                nextCursor = page.next
                if failure != nil { failure = nil }
            }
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

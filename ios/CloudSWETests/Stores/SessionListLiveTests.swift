import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ state: SampleState = .chats, now: @escaping @MainActor () -> Date = { Sample.now })
    -> (SampleService, SessionListStore)
{
    let service = SampleService(state)
    return (service, SessionListStore(service: service, now: now))
}

private func paged(_ state: SampleState, by size: Int) -> SampleState {
    var state = state
    state.pageSize = size
    return state
}

/// A newer copy of a chat's session, the way an open chat's stream would hold it.
private func newer(_ row: SessionSummary, run: RunState, by seconds: TimeInterval = 60) -> Session {
    Sample.session(
        id: row.id, title: row.title, activeConversationId: row.activeConversationId, run: run,
        archivedAt: row.archivedAt, createdAt: row.createdAt, updatedAt: row.updatedAt.addingTimeInterval(seconds))
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListPagingTests {
    @Test func aRefusedCursorLoadsTheListAgainFromTheTop() async {
        let (service, store) = makeStore(paged(.chats, by: 4))
        await store.chats.refresh()
        service.onNext(.sessions, .fail(.refusal(.invalidCursor)))
        await store.chats.loadMore()
        #expect(store.chats.titles == Array(Board.chats.prefix(4)))
        #expect(store.chats.hasMore)
        #expect(store.chats.failure == nil)
        #expect(!store.chats.isLoadingMore)
        // The first page, the refused page, and the list loaded again with no cursor.
        let calls = service.calls(to: .sessions)
        #expect(calls.count == 3)
        guard case .sessions(let again) = calls.last else { return }
        #expect(again.cursor == nil)
        await store.chats.loadMore()
        #expect(store.chats.titles == Board.chats)
    }

    @Test func aRefusedCursorOnTheArchivedListRecoversToo() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.archived.refresh()
        service.onNext(.sessions, .fail(.refusal(.invalidCursor)))
        await store.archived.loadMore()
        #expect(store.archived.failure == nil)
        #expect(store.archived.titles == Array(Board.archived.prefix(2)))
        #expect(store.archived.hasMore)
    }

    @Test func aRefusedCursorOnSearchRecoversToo() async throws {
        let (service, store) = makeStore(paged(.search, by: 2))
        await store.search("retry")
        let search = try #require(store.searchResults)
        service.onNext(.searchSessions, .fail(.refusal(.invalidCursor)))
        await search.results.loadMore()
        #expect(search.results.failure == nil)
        #expect(search.results.rows.count == 2)
        #expect(search.results.hasMore)
    }

    @Test func otherRefusalsOfAPageAreShownNotRetriedForever() async {
        let (service, store) = makeStore(paged(.chats, by: 4))
        await store.chats.refresh()
        service.onNext(.sessions, .fail(.refusal(.invalidRequest)))
        await store.chats.loadMore()
        #expect(store.chats.failure?.code == .invalidRequest)
        #expect(store.chats.rows.count == 4)
        #expect(service.calls(to: .sessions).count == 2)
    }

    @Test func aRowThatMovedBetweenPagesIsNeverListedTwice() async throws {
        let (service, store) = makeStore(paged(.chats, by: 3))
        await store.chats.refresh()
        let gate = SampleGate()
        service.onNext(.sessions, .holdAnswer(gate))
        let page = Task { await store.chats.loadMore() }
        await gate.arrived()
        // A chat becomes the newest while the second page is on its way, then a refresh lands first.
        service.update { $0.summaries.append(Sample.summary(title: "Brand new", updatedAt: Sample.now.addingTimeInterval(10))) }
        await store.chats.refresh()
        gate.release()
        await page.value
        let ids = store.chats.rows.map(\.id)
        #expect(Set(ids).count == ids.count)
        #expect(store.chats.titles.first == "Brand new")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListOptimisticTests {
    @Test func archiveMovesTheRowBeforeTheServerAnswers() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        let gate = service.holdNext(.archiveSession)
        let archive = Task { try await store.archive(id) }
        await gate.arrived()
        #expect(!store.chats.titles.contains("Dark mode for the scoreboard"))
        #expect(store.archived.titles.first == "Dark mode for the scoreboard")
        #expect(store.archived.rows.first?.archivedAt != nil)
        gate.release()
        try await archive.value
        #expect(store.archived.titles.first == "Dark mode for the scoreboard")
        #expect(store.archived.rows.filter { $0.id == id }.count == 1)
    }

    @Test func unarchiveMovesTheRowBeforeTheServerAnswers() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Move sign-in to PKCE").id
        let gate = service.holdNext(.unarchiveSession)
        let unarchive = Task { try await store.unarchive(id) }
        await gate.arrived()
        #expect(store.chats.titles.contains("Move sign-in to PKCE"))
        #expect(!store.archived.titles.contains("Move sign-in to PKCE"))
        gate.release()
        try await unarchive.value
        #expect(store.chats.rows.first { $0.id == id }?.archivedAt == nil)
    }

    @Test func renameShowsTheNewTitleBeforeTheServerAnswers() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        let gate = service.holdNext(.updateSession)
        let rename = Task { try await store.rename(id, to: "Dark scoreboard") }
        await gate.arrived()
        #expect(store.chats.rows.first { $0.id == id }?.title == "Dark scoreboard")
        gate.release()
        try await rename.value
        #expect(store.chats.rows.first { $0.id == id }?.title == "Dark scoreboard")
    }

    @Test func aRefusedChangePutsEveryRowBackWhereItWas() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let chats = store.chats.rows
        let archived = store.archived.rows
        let chat = try service.chat("Dark mode for the scoreboard").id
        let old = try service.chat("Move sign-in to PKCE").id

        service.onNext(.archiveSession, .fail(.refusal(.sessionNotFound)))
        let archiveError = await serviceError { try await store.archive(chat) }
        #expect(archiveError?.code == .sessionNotFound)
        service.onNext(.unarchiveSession, .fail(.noAnswer))
        let unarchiveError = await serviceError { try await store.unarchive(old) }
        #expect(unarchiveError == .noAnswer)
        service.onNext(.updateSession, .fail(.noAnswer))
        let renameError = await serviceError { try await store.rename(chat, to: "Other") }
        #expect(renameError == .noAnswer)

        #expect(store.chats.rows == chats)
        #expect(store.archived.rows == archived)
    }

    @Test func aRefusedArchiveAlsoRestoresTheSearchResult() async throws {
        let (service, store) = makeStore(.search)
        await store.search("retry")
        let before = try #require(store.searchResults).results.rows
        let id = try service.chat("Retry Git proxy pushes on 429").id
        service.onNext(.archiveSession, .fail(.noAnswer))
        _ = await serviceError { try await store.archive(id) }
        #expect(store.searchResults?.results.rows == before)
    }

    @Test func archivingAnArchivedChatChangesNothing() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        try await store.archive(id)
        let archived = store.archived.rows
        let chats = store.chats.rows
        try await store.archive(id)
        #expect(store.archived.rows == archived)
        #expect(store.chats.rows == chats)
        #expect(service.calls(to: .archiveSession).count == 2)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListCurrentTests {
    @Test func anOpenChatsNewerStateShowsOnItsRow() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let row = try #require(store.chats.rows.first { $0.title == "Dark mode for the scoreboard" })
        #expect(!row.isRunning)
        // A minute newer than the newest row, so the fold must move it to the top.
        let newest = try #require(store.chats.rows.map(\.updatedAt).max())
        let later = newest.timeIntervalSince(row.updatedAt) + 60
        store.fold(newer(row, run: .running(RunID(Sample.uuid(1))), by: later))
        let folded = try #require(store.chats.rows.first { $0.id == row.id })
        #expect(folded.isRunning)
        #expect(folded.updatedAt == row.updatedAt.addingTimeInterval(later))
        #expect(folded.preview == row.preview)
        // It is now the newest, so it leads the list.
        #expect(store.chats.rows.first?.id == row.id)
        #expect(service.calls(to: .sessions).count == 1)
    }

    @Test func anOlderStateOrAnArchivedOneNeverReplacesTheRow() async throws {
        let (_, store) = makeStore()
        await store.chats.refresh()
        let row = try #require(store.chats.rows.first { $0.title == "Dark mode for the scoreboard" })
        store.fold(newer(row, run: .running(RunID(Sample.uuid(1))), by: -60))
        #expect(store.chats.rows.first { $0.id == row.id } == row)
        let archived = Sample.session(
            id: row.id, title: row.title, activeConversationId: row.activeConversationId, run: .idle,
            archivedAt: Sample.now, createdAt: row.createdAt, updatedAt: row.updatedAt.addingTimeInterval(60))
        store.fold(archived)
        #expect(store.chats.rows.first { $0.id == row.id } == row)
    }

    @Test func openChatsAreFoldedBeforeTheServerAnswers() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let row = try #require(store.chats.rows.first { $0.title == "Dark mode for the scoreboard" })
        let session = newer(row, run: .running(RunID(Sample.uuid(1))))
        store.openChatSessions = { [session] }
        let gate = service.holdNext(.sessions)
        let refresh = Task { await store.refreshLoaded() }
        await gate.arrived()
        #expect(store.chats.rows.first { $0.id == row.id }?.isRunning == true)
        gate.release()
        await refresh.value
    }

    @Test func anOpenChatsStateNeverReplacesANewerRowFromAFetchOnItsWay() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let row = try #require(store.chats.rows.first { $0.title == "Dark mode for the scoreboard" })
        // On the server the run finished two minutes after the row; the phone's chat last saw it running at one minute.
        let finished = Sample.summary(
            id: row.id, title: row.title, preview: row.preview, run: .completed("run-2"),
            activeConversationId: row.activeConversationId, repo: row.baseRepo?.name, createdAt: row.createdAt,
            updatedAt: row.updatedAt.addingTimeInterval(120))
        service.update { state in state.summaries = state.summaries.map { $0.id == row.id ? finished : $0 } }
        let gate = SampleGate()
        service.onNext(.sessions, .holdAnswer(gate))
        let fetch = Task { await store.chats.refresh() }
        await gate.arrived()

        store.fold(newer(row, run: .running(RunID(Sample.uuid(1))), by: 60))
        #expect(store.chats.rows.first { $0.id == row.id }?.isRunning == true)
        gate.release()
        await fetch.value

        let landed = try #require(store.chats.rows.first { $0.id == row.id })
        #expect(!landed.isRunning, "the fold's edit must not be replayed over the newer row")
        #expect(landed.updatedAt == finished.updatedAt)
    }

    @Test func comingBackRefreshesWhatWasLoadedAndLeavesFreshListsAlone() async {
        let clock = TestClock()
        let (service, store) = makeStore(now: { clock.date })
        await store.chats.refresh()
        await store.refreshLoaded(ifOlderThan: 5)
        #expect(service.calls(to: .sessions).count == 1)
        clock.date = clock.date.addingTimeInterval(6)
        await store.refreshLoaded(ifOlderThan: 5)
        // The archived list was never opened, so it is not fetched.
        #expect(service.calls(to: .sessions).count == 2)
        #expect(store.archived.state == .loading)
        await store.archived.refresh()
        clock.date = clock.date.addingTimeInterval(10)
        await store.refreshLoaded()
        #expect(service.calls(to: .sessions).count == 5)
    }

    @Test func aFailedRefreshOnReturnKeepsTheRows() async {
        let (service, store) = makeStore()
        await store.chats.refresh()
        service.onNext(.sessions, .fail(.noAnswer))
        await store.refreshLoaded()
        #expect(store.chats.isOffline)
        #expect(store.chats.titles == Board.chats)
    }
}

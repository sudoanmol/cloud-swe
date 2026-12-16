import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ state: SampleState = .chats) -> (SampleService, SessionListStore) {
    let service = SampleService(state)
    return (service, SessionListStore(service: service, now: { Sample.now }))
}

private func paged(_ state: SampleState, by size: Int) -> SampleState {
    var state = state
    state.pageSize = size
    return state
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListLoadingTests {
    @Test func firstLoadShowsTheBoardsChats() async {
        let (_, store) = makeStore()
        #expect(store.chats.state == .loading)
        await store.chats.refresh()
        #expect(store.chats.titles == Board.chats)
        #expect(store.chats.loadedAt == Sample.now)
        #expect(!store.chats.hasMore)
        #expect(!store.chats.isOffline)
        #expect(store.runningCount == 2)
        #expect(store.openRequestCount == 2)
        #expect(store.chats(matching: .needsYou).map(\.title) == ["Fix the flaky keep-alive test"])
        let sections = store.chatSections()
        #expect(sections.map(\.kind) == [.active, .today, .earlier])
        #expect(sections.map { $0.chats.compactMap(\.title) } == [
            Array(Board.chats[0...1]), Array(Board.chats[2...3]), Array(Board.chats[4...5]),
        ])
        #expect(store.chatSections(.running).map(\.kind) == [.active])
    }

    @Test func archivedListSaysWhenEachChatGoes() async {
        let (_, store) = makeStore()
        await store.archived.refresh()
        #expect(store.archived.titles == Board.archived)
        #expect(store.archived.rows.map { $0.daysUntilDeletion(now: Sample.now) } == [27, 19, 6, 1])
    }

    @Test func anEmptyAccountLoadsEmptyLists() async {
        let (_, store) = makeStore(SampleState())
        await store.chats.refresh()
        #expect(store.chats.state == .loaded([]))
        #expect(store.openRequestCount == 0)
        #expect(store.chatSections().isEmpty)
    }

    @Test func pagesByCursorUntilTheEnd() async {
        let (service, store) = makeStore(paged(.chats, by: 4))
        await store.chats.refresh()
        #expect(store.chats.titles == Array(Board.chats.prefix(4)))
        #expect(store.chats.hasMore)
        await store.chats.loadMore()
        #expect(store.chats.titles == Board.chats)
        #expect(!store.chats.hasMore)
        await store.chats.loadMore()
        let calls = service.calls(to: .sessions)
        #expect(calls.count == 2)
        guard case .sessions(let second) = calls.last else { return }
        #expect(second.cursor != nil)
        #expect(!second.archived)
    }

    @Test func neverLoadsTwoPagesAtOnce() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        let gate = service.holdNext(.sessions)
        let first = Task { await store.chats.loadMore() }
        await gate.arrived()
        #expect(store.chats.isLoadingMore)
        await store.chats.loadMore()
        #expect(service.calls(to: .sessions).count == 2)
        gate.release()
        await first.value
        #expect(!store.chats.isLoadingMore)
        #expect(store.chats.titles == Array(Board.chats.prefix(4)))
    }

    @Test func aPageThatARefreshOvertookIsDropped() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        let gate = service.holdNext(.sessions)
        let page = Task { await store.chats.loadMore() }
        await gate.arrived()
        await store.chats.refresh()
        gate.release()
        await page.value
        #expect(store.chats.titles == Array(Board.chats.prefix(2)))
        #expect(store.chats.hasMore)
    }

    @Test func aRefreshKeepsThePagesLoadedAfterTheFirst() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        await store.chats.loadMore()
        #expect(store.chats.titles == Array(Board.chats.prefix(4)))
        await store.chats.refresh()
        #expect(store.chats.titles == Array(Board.chats.prefix(4)))
        #expect(store.chats.hasMore)
        await store.chats.loadMore()
        #expect(store.chats.titles == Board.chats)
        #expect(service.calls(to: .sessions).count == 5, "the refresh read its first page and the page kept under it")
    }

    @Test func aChatAddedUnderTheFirstPageShowsAfterARefresh() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        await store.chats.loadMore()
        await store.chats.loadMore()
        #expect(store.chats.titles == Board.chats)
        #expect(!store.chats.hasMore)
        // A chat joins the server's list just under the first page, as one unarchived on another phone does.
        let third = store.chats.rows[2].updatedAt
        #expect(store.chats.rows[1].updatedAt > third.addingTimeInterval(1))
        service.update { $0.summaries.append(Sample.summary(title: "Added", updatedAt: third.addingTimeInterval(1))) }
        await store.chats.refresh()
        #expect(store.chats.titles == Array(Board.chats.prefix(2)) + ["Added"] + Board.chats.suffix(4))
        #expect(!store.chats.hasMore)
    }

    @Test func aScreenThatLeavesMidReadDoesNotStrandTheNextOne() async {
        let (service, store) = makeStore()
        let gate = service.holdNext(.sessions)
        let chatsTab = Task { await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter) }
        await gate.arrived()
        // The person picks another tab: the first screen's task is cancelled, and the next screen asks.
        chatsTab.cancel()
        await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        gate.release()
        await chatsTab.value
        #expect(store.chats.titles == Board.chats)
        #expect(service.calls(to: .sessions).count == 1)
    }

    @Test func aRowThatMovedIntoTheFirstPageShowsOnce() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        await store.chats.loadMore()
        service.update { state in
            guard let index = state.summaries.firstIndex(where: { $0.title == Board.chats[3] }) else { return }
            state.summaries[index] = state.summaries[index].touched(at: Sample.now.addingTimeInterval(60))
        }
        await store.chats.refresh()
        #expect(store.chats.titles == [Board.chats[3], Board.chats[0], Board.chats[1], Board.chats[2]])
        await store.chats.loadMore()
        #expect(store.chats.titles == [Board.chats[3]] + Board.chats.prefix(3) + Board.chats.suffix(2))
    }

    @Test func aChatGoneFromTheFirstPageLeavesTheList() async {
        let (service, store) = makeStore(paged(.chats, by: 2))
        await store.chats.refresh()
        await store.chats.loadMore()
        service.update { $0.summaries.removeAll { $0.title == Board.chats[1] } }
        await store.chats.refresh()
        #expect(store.chats.titles == [Board.chats[0], Board.chats[2], Board.chats[3], Board.chats[4]])
        #expect(store.chats.hasMore)
    }

    @Test func aRefreshAskedForWhileOneIsOnItsWayOrJustAnsweredFetchesNothing() async {
        let clock = TestClock()
        let service = SampleService(.chats)
        let store = SessionListStore(service: service, now: { clock.date })
        let gate = service.holdNext(.sessions)
        let first = Task { await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter) }
        await gate.arrived()
        await store.refreshLoaded(ifOlderThan: 1)
        gate.release()
        await first.value
        await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        #expect(service.calls(to: .sessions).count == 1)

        clock.date = Sample.now.addingTimeInterval(SessionListStore.foregroundRefreshAfter)
        await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        #expect(service.calls(to: .sessions).count == 2)
    }

    @Test func theSectionsAreWorkedOutOncePerChangeOfTheRows() async throws {
        let (_, store) = makeStore()
        await store.chats.refresh()
        _ = store.chatSections()
        _ = store.chatSections()
        #expect(store.sectionsMade == 1)
        let first = try #require(store.chats.rows.first)
        try await store.rename(first.id, to: "Renamed")
        #expect(store.chatSections().flatMap(\.chats).first?.title == "Renamed")
        #expect(store.sectionsMade == 2)
    }

    @Test func aLaunchShowsTheChatsTheLastOneKeptAndReplacesThemWithTheFirstPage() async {
        let directory = FileManager.default.temporaryDirectory.appending(path: "kept-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let kept = KeptAnswers(directory: directory)
        let service = SampleService(paged(.chats, by: 4))
        let first = SessionListStore(service: service, kept: kept, now: { Sample.now })
        await first.chats.refresh()
        await first.chats.loadMore()

        let next = SessionListStore(service: service, kept: kept, now: { Sample.now })
        #expect(next.chats.titles == Board.chats, "on screen before anything is fetched")
        #expect(next.chats.loadedAt == nil)
        #expect(!next.chats.hasMore)
        service.update { $0.summaries.removeAll { $0.title == Board.chats[5] } }
        await next.chats.refresh()
        #expect(next.chats.titles == Array(Board.chats.prefix(4)), "kept rows are not a page to keep under it")
        #expect(next.chats.hasMore)
        await next.chats.loadMore()
        #expect(next.chats.titles == Array(Board.chats.prefix(5)))
        #expect(kept.read(.chats, as: [SessionSummary].self)?.compactMap(\.title) == Array(Board.chats.prefix(5)))
    }

    @Test func aRefreshThatAnswersAfterSignOutKeepsNoChats() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "kept-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let kept = KeptAnswers(directory: directory)
        let service = SampleService(.chats)
        let store = SessionListStore(service: service, kept: kept, now: { Sample.now })
        let gate = SampleGate()
        service.onNext(.sessions, .holdAnswer(gate))
        let late = Task { await store.chats.refresh() }
        await gate.arrived()
        // The person signs out while the list is on its way.
        kept.forget()
        gate.release()
        await late.value
        #expect(store.chats.titles == Board.chats, "the old store still got its answer")
        let next = SessionListStore(service: service, kept: KeptAnswers(directory: directory), now: { Sample.now })
        #expect(next.chats.state == .loading, "nothing of the last sign-in shows before the next one's own answer")
    }

    @Test func anOlderRefreshNeverReplacesANewerOne() async throws {
        let (service, store) = makeStore()
        let gate = SampleGate()
        service.onNext(.sessions, .holdAnswer(gate))
        let older = Task { await store.chats.refresh() }
        await gate.arrived()
        service.update { $0.summaries = [Sample.summary(title: "Newer")] }
        await store.chats.refresh()
        gate.release()
        await older.value
        #expect(store.chats.titles == ["Newer"])
    }

    @Test func offlineKeepsTheLastGoodList() async {
        let clock = TestClock()
        let service = SampleService()
        let store = SessionListStore(service: service, now: { clock.date })
        await store.chats.refresh()
        clock.date = Sample.now.addingTimeInterval(120)
        service.onNext(.sessions, .fail(.noAnswer))
        await store.chats.refresh()
        #expect(store.chats.isOffline)
        #expect(store.chats.titles == Board.chats)
        #expect(store.chats.loadedAt == Sample.now)
        await store.chats.refresh()
        #expect(!store.chats.isOffline)
        #expect(store.chats.failure == nil)
        #expect(store.chats.loadedAt == clock.date)
    }

    @Test func aFailedFirstLoadFailsAndLoadsAgain() async {
        let (service, store) = makeStore()
        service.onNext(.sessions, .fail(.noAnswer))
        await store.chats.refresh()
        #expect(store.chats.state == .failed(.noAnswer))
        #expect(store.chats.error == .noAnswer)
        #expect(!store.chats.isOffline)
        let gate = service.holdNext(.sessions)
        let again = Task { await store.chats.refresh() }
        await gate.arrived()
        #expect(store.chats.state == .loading)
        gate.release()
        await again.value
        #expect(store.chats.titles == Board.chats)
    }

    @Test func aRefusedRefreshKeepsTheRowsWithoutGoingOffline() async {
        let (service, store) = makeStore()
        await store.chats.refresh()
        service.onNext(.sessions, .fail(.signedOut))
        await store.chats.refresh()
        #expect(store.chats.failure == .signedOut)
        #expect(!store.chats.isOffline)
        #expect(store.chats.titles == Board.chats)
    }

    @Test func aFailedPageKeepsTheRowsAndCanBeAskedAgain() async {
        let (service, store) = makeStore(paged(.chats, by: 4))
        await store.chats.refresh()
        service.onNext(.sessions, .fail(.noAnswer))
        await store.chats.loadMore()
        #expect(store.chats.isOffline)
        #expect(store.chats.rows.count == 4)
        #expect(store.chats.hasMore)
        await store.chats.loadMore()
        #expect(store.chats.titles == Board.chats)
        #expect(!store.chats.isOffline)
    }

    @Test func aCancelledLoadChangesNothing() async {
        let (service, store) = makeStore()
        let gate = service.holdNext(.sessions)
        let load = Task { await store.chats.refresh() }
        await gate.arrived()
        load.cancel()
        await load.value
        #expect(store.chats.state == .loading)
        #expect(store.chats.failure == nil)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListMutationTests {
    @Test func renameTakesTheServersTitle() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        try await store.rename(id, to: "  Dark mode  ")
        let row = try #require(store.chats.rows.first { $0.id == id })
        #expect(row.title == "Dark mode")
        #expect(row.preview == "Dark mode is in. I opened a pull request.")
        #expect(row.baseRepo?.name == "sudoanmol/bubbles")
        #expect(service.calls.last == .updateSession(id, UpdateSessionRequest(title: "  Dark mode  ")))
    }

    @Test func aRefusedRenameChangesNothing() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        let error = await serviceError { try await store.rename(id, to: "   ") }
        #expect(error?.code == .invalidRequest)
        #expect(store.chats.titles == Board.chats)
    }

    @Test func archiveMovesTheRowToTheArchivedList() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Fix the flaky keep-alive test").id
        try await store.archive(id)
        #expect(!store.chats.titles.contains("Fix the flaky keep-alive test"))
        #expect(store.archived.titles == ["Fix the flaky keep-alive test"] + Board.archived)
        #expect(store.archived.rows.first?.archivedAt == Sample.now)
        #expect(store.openRequestCount == 0)
    }

    @Test func unarchiveMovesTheRowBackByItsActivity() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Move sign-in to PKCE").id
        try await store.unarchive(id)
        #expect(store.archived.titles == Array(Board.archived.dropFirst()))
        // Three days old: older than the E2B chat (two days), newer than the audit (four).
        #expect(store.chats.titles == Array(Board.chats.prefix(5)) + ["Move sign-in to PKCE", Board.chats[5]])
        #expect(store.chats.rows.first { $0.id == id }?.archivedAt == nil)
    }

    @Test func aRowOlderThanTheLoadedPagesWaitsForItsPage() async throws {
        let (service, store) = makeStore(paged(.chats, by: 4))
        await store.chats.refresh()
        await store.archived.refresh()
        let id = try service.chat("Move sign-in to PKCE").id
        try await store.unarchive(id)
        #expect(store.chats.rows.count == 4)
        await store.chats.loadMore()
        #expect(store.chats.titles.filter { $0 == "Move sign-in to PKCE" }.count == 1)
    }

    @Test(arguments: [SampleRoute.archiveSession, .unarchiveSession, .updateSession])
    func aFailedMutationThrowsAndChangesNothing(route: SampleRoute) async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        await store.archived.refresh()
        let chat = try service.chat("Dark mode for the scoreboard").id
        let old = try service.chat("Move sign-in to PKCE").id
        service.onNext(route, .fail(.noAnswer))
        let error = await serviceError {
            switch route {
            case .archiveSession: try await store.archive(chat)
            case .unarchiveSession: try await store.unarchive(old)
            default: try await store.rename(chat, to: "Other")
            }
        }
        #expect(error == .noAnswer)
        #expect(store.chats.titles == Board.chats)
        #expect(store.archived.titles == Board.archived)
    }

    @Test func aRefreshAnsweredBeforeAnArchiveCannotBringTheRowBack() async throws {
        let (service, store) = makeStore()
        await store.chats.refresh()
        let id = try service.chat("Dark mode for the scoreboard").id
        let gate = SampleGate()
        service.onNext(.sessions, .holdAnswer(gate))
        let stale = Task { await store.chats.refresh() }
        await gate.arrived()
        try await store.archive(id)
        gate.release()
        await stale.value
        #expect(!store.chats.titles.contains("Dark mode for the scoreboard"))
        #expect(store.chats.rows.count == 5)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListSearchTests {
    @Test func findsEveryChatAndPages() async throws {
        let (service, store) = makeStore(paged(.search, by: 3))
        await store.search("  retry ")
        let search = try #require(store.searchResults)
        #expect(search.query == "retry")
        #expect(search.results.rows.count == 3)
        await search.results.loadMore()
        #expect(search.results.rows.map(\.session.title) == [
            "Retry Git proxy pushes on 429", "Fix the flaky keep-alive test", "Back off and retry follow-up delivery",
            "Spike a queue for webhooks",
        ])
        #expect(search.results.rows.map(\.match) == [
            .title, .preview(snippet: "…the renewal now waits for one retry before it gives up and logs why."),
            .title, .repo,
        ])
        #expect(search.results.rows.last?.session.archivedAt != nil)
        #expect(!store.isSearching)
        #expect(service.calls(to: .searchSessions).count == 2)
    }

    @Test func noMatchIsAnEmptyList() async {
        let (_, store) = makeStore()
        await store.search("webhook retry")
        #expect(store.searchResults?.results.state == .loaded([]))
    }

    @Test func aNewerQueryCancelsTheOlder() async {
        let (service, store) = makeStore(.search)
        let gate = service.holdNext(.searchSessions)
        let older = Task { await store.search("retry") }
        await gate.arrived()
        #expect(store.isSearching)
        await store.search("keep-alive")
        // The older call was cancelled, so this returns without the gate being released.
        await older.value
        #expect(store.searchResults?.query == "keep-alive")
        gate.release()
        #expect(store.searchResults?.results.rows.map(\.session.title) == ["Fix the flaky keep-alive test"])
        #expect(!store.isSearching)
    }

    @Test func theLastResultsStayUntilTheNextAnswer() async {
        let (service, store) = makeStore(.search)
        await store.search("retry")
        let gate = service.holdNext(.searchSessions)
        let next = Task { await store.search("scoreboard") }
        await gate.arrived()
        #expect(store.searchResults?.query == "retry")
        #expect(store.isSearching)
        gate.release()
        await next.value
        #expect(store.searchResults?.query == "scoreboard")
    }

    @Test func aBlankQueryClearsTheResults() async {
        let (service, store) = makeStore(.search)
        await store.search("retry")
        await store.search("   ")
        #expect(store.searchResults == nil)
        #expect(!store.isSearching)
        #expect(service.calls(to: .searchSessions).count == 1)
    }

    @Test func aCancelledCallerCancelsItsSearch() async {
        let (service, store) = makeStore(.search)
        let gate = service.holdNext(.searchSessions)
        let search = Task { await store.search("retry") }
        await gate.arrived()
        search.cancel()
        await search.value
        #expect(store.searchResults == nil)
        #expect(!store.isSearching)
    }

    @Test func aFailedSearchSaysWhy() async {
        let (service, store) = makeStore(.search)
        service.onNext(.searchSessions, .fail(.noAnswer))
        await store.search("retry")
        #expect(store.searchResults?.results.state == .failed(.noAnswer))
    }

    @Test func mutationsReachTheResults() async throws {
        let (service, store) = makeStore(.search)
        await store.search("retry")
        await store.archived.refresh()
        let id = try service.chat("Back off and retry follow-up delivery").id
        try await store.rename(id, to: "Retry delivery")
        try await store.archive(id)
        let row = try #require(store.searchResults?.results.rows.first { $0.id == id })
        #expect(row.session.title == "Retry delivery")
        #expect(row.session.archivedAt == Sample.now)
        #expect(store.archived.titles.first == "Retry delivery")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SessionListInboxTests {
    @Test func countsWhatWaitsAndListsFinishedChatsAsUpdates() async {
        let (_, store) = makeStore(.inbox)
        await store.chats.refresh()
        #expect(store.openRequestCount == 2)
        #expect(store.updates.map(\.title) == ["Bump Pi and rerun codemode tests", "Audit the sandbox_not_ready path"])
    }

    @Test func countsOpenRequestsNotChats() async {
        let (_, store) = makeStore()
        await store.chats.refresh()
        #expect(store.chats(matching: .needsYou).count == 1)
        #expect(store.openRequestCount == 2)
    }
}

extension SessionSummary {
    fileprivate func touched(at date: Date) -> SessionSummary {
        SessionSummary(
            id: id, title: title, preview: preview, run: run, openRequests: openRequests,
            activeConversationId: activeConversationId, baseRepo: baseRepo, archivedAt: archivedAt,
            createdAt: createdAt, updatedAt: date)
    }
}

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
        await store.inbox.refresh()
        #expect(store.chats.state == .loaded([]))
        #expect(store.inbox.state == .loaded([]))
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
        await store.inbox.refresh()
        let id = try service.chat("Fix the flaky keep-alive test").id
        try await store.archive(id)
        #expect(!store.chats.titles.contains("Fix the flaky keep-alive test"))
        #expect(store.archived.titles == ["Fix the flaky keep-alive test"] + Board.archived)
        #expect(store.archived.rows.first?.archivedAt == Sample.now)
        #expect(store.inbox.rows.isEmpty)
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
    @Test func listsWhatWaitsOnTheUserNewestFirst() async throws {
        let (service, store) = makeStore(.inbox)
        await store.inbox.refresh()
        #expect(store.inbox.rows.map(\.session.title) == ["Wire up Stripe checkout", "Fix the flaky keep-alive test"])
        guard case .secret(let secret) = store.inbox.rows.first?.request,
            case .question(let question) = store.inbox.rows.last?.request
        else {
            Issue.record("Expected a secret request, then a question")
            return
        }
        #expect(secret.name == "STRIPE_API_KEY")
        #expect(question.questions.count == 2)
        #expect(store.inbox.rows.last?.session.isRunning == true)
        #expect(store.openRequestCount == 2)
        #expect(store.updates.map(\.title) == ["Bump Pi and rerun codemode tests", "Audit the sandbox_not_ready path"])
        // Only the chats that wait are read.
        #expect(service.calls(to: .session).count == 2)
    }

    @Test func countsOpenRequestsNotChats() async {
        let (_, store) = makeStore()
        await store.inbox.refresh()
        #expect(store.inbox.rows.count == 2)
        #expect(Set(store.inbox.rows.map(\.session.id)).count == 1)
        #expect(store.openRequestCount == 2)
    }

    @Test func decliningASecretTakesItsCardAway() async throws {
        let (service, store) = makeStore(.inbox)
        await store.inbox.refresh()
        let item = try #require(store.inbox.rows.first)
        guard case .secret(let secret) = item.request else { return }
        try await store.answerSecretRequest(secret.id, in: item.session.id, .decline)
        #expect(store.inbox.rows.map(\.session.title) == ["Fix the flaky keep-alive test"])
        #expect(store.openRequestCount == 1)
        #expect(store.chats.rows.first { $0.id == item.session.id }?.needsYou == false)
        #expect(service.calls.last == .answerSecretRequest(secret.id, item.session.id, hosts: nil, valueLength: 0))
    }

    @Test func savingASecretPutsItInTheEnvironment() async throws {
        let (service, store) = makeStore(.inbox)
        await store.inbox.refresh()
        let item = try #require(store.inbox.rows.first)
        guard case .secret(let secret) = item.request else { return }
        try await store.answerSecretRequest(
            secret.id, in: item.session.id, .provide(value: "sk_test_marker", hosts: ["api.stripe.com"]))
        #expect(store.openRequestCount == 1)
        #expect(try service.state.environment("staging").networkSecrets[secret.name]?.hosts == ["api.stripe.com"])
        #expect(!String(describing: service.calls).contains("sk_test_marker"))
    }

    @Test func answeringAQuestionTakesItsCardAway() async throws {
        let (_, store) = makeStore(.inbox)
        await store.inbox.refresh()
        let item = try #require(store.inbox.rows.last)
        guard case .question(let question) = item.request else { return }
        let answers = AnswerQuestionRequest.answers([
            AnswerItem(questionIndex: 0, optionIndexes: [0]), AnswerItem(questionIndex: 1, optionIndexes: [0]),
        ])
        try await store.answerQuestion(question.id, in: item.session.id, answers)
        // A repeat gets the first answer back and counts nothing twice.
        try await store.answerQuestion(question.id, in: item.session.id, answers)
        #expect(store.inbox.rows.map(\.session.title) == ["Wire up Stripe checkout"])
        #expect(store.openRequestCount == 1)
    }

    @Test func aRefusedAnswerKeepsTheCard() async throws {
        let (_, store) = makeStore(.inbox)
        await store.inbox.refresh()
        let item = try #require(store.inbox.rows.last)
        guard case .question(let question) = item.request else { return }
        let error = await serviceError {
            try await store.answerQuestion(
                question.id, in: item.session.id, .answers([AnswerItem(questionIndex: 0, optionIndexes: [0])]))
        }
        #expect(error?.code == .invalidRequest)
        #expect(store.inbox.rows.count == 2)
        #expect(store.openRequestCount == 2)
    }

    @Test(arguments: [SampleRoute.sessions, .session])
    func offlineKeepsTheCards(route: SampleRoute) async {
        let (service, store) = makeStore(.inbox)
        await store.inbox.refresh()
        service.onNext(route, .fail(.noAnswer))
        await store.inbox.refresh()
        #expect(store.inbox.isOffline)
        #expect(store.inbox.rows.count == 2)
    }

    @Test(arguments: [SampleRoute.sessions, .session])
    func aFailedFirstLoadFails(route: SampleRoute) async {
        let (service, store) = makeStore(.inbox)
        service.onNext(route, .fail(.noAnswer))
        await store.inbox.refresh()
        #expect(store.inbox.state == .failed(.noAnswer))
    }

    @Test func aCancelledLoadChangesNothing() async {
        let (service, store) = makeStore(.inbox)
        let gate = service.holdNext(.session)
        let load = Task { await store.inbox.refresh() }
        await gate.arrived()
        load.cancel()
        await load.value
        #expect(store.inbox.state == .loading)
        #expect(store.inbox.failure == nil)
    }
}

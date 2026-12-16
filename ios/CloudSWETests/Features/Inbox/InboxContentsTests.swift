import Foundation
import Testing

@testable import CloudSWE

@Suite struct InboxFormatTests {
    @Test func onlyTheServersOwnMessageIsShown() {
        #expect(InboxFormat.serverMessage(for: .refusal(.inputQueueFull)) != nil)
        #expect(InboxFormat.serverMessage(for: .noAnswer) == nil)
        #expect(InboxFormat.serverMessage(for: .signedOut) == nil)
        #expect(InboxFormat.serverMessage(for: .badAnswer(status: 502)) == nil)
    }
}

@Suite struct InboxContentsTests {
    private func loadedStore(_ state: SampleState = .inbox) async -> (SessionListStore, InboxRequests, ReadState) {
        let suite = "inbox-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let read = ReadState(defaults: defaults, now: Sample.ago(days: 60))
        let service = SampleService(state)
        let store = SessionListStore(service: service, now: { Sample.now })
        let requests = InboxRequests(service: service, sessions: store, sleep: { _ in })
        await store.chats.refresh()
        await requests.refresh()
        return (store, requests, read)
    }

    private func contents(
        _ filter: InboxFilter, _ store: SessionListStore, _ requests: InboxRequests, _ read: ReadState
    ) -> InboxContents {
        InboxContents.of(
            filter,
            requests: requests.items,
            updates: store.updates,
            chats: store.chats.rows,
            isUnread: { read.isUnread($0) }
        )
    }

    @Test func allShowsTheOpenRequestsAndTheUpdatesAndNeedsYouFiltersToRequests() async {
        let (store, requests, read) = await loadedStore()
        let shown = contents(.all, store, requests, read)
        #expect(shown.requests.map(\.session.title) == ["Wire up Stripe checkout", "Fix the flaky keep-alive test"])
        #expect(
            shown.updates.map(\.chat.title)
                == ["Bump Pi and rerun codemode tests", "Audit the sandbox_not_ready path"])
        #expect(shown.unread.isEmpty)
        #expect(!shown.isEmpty)

        let needsYou = contents(.needsYou, store, requests, read)
        #expect(needsYou.requests.count == 2)
        #expect(needsYou.updates.isEmpty)
        #expect(needsYou.unread.isEmpty)
    }

    @Test func doneKeepsOnlyFinishedRuns() async {
        let (store, requests, read) = await loadedStore()
        let shown = contents(.done, store, requests, read)
        #expect(shown.updates.map(\.chat.title) == ["Bump Pi and rerun codemode tests"])
        #expect(shown.requests.isEmpty)
        #expect(shown.unread.isEmpty)
    }

    @Test func unreadListsEveryChatNotOpenedHere() async {
        let (store, requests, read) = await loadedStore()
        #expect(contents(.unread, store, requests, read).unread.count == 4)

        for chat in store.chats.rows { read.markRead(chat) }
        #expect(contents(.unread, store, requests, read).unread.isEmpty)
        #expect(contents(.unread, store, requests, read).isEmpty)
    }
}

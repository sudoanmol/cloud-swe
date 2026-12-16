import Foundation
import Testing

@testable import CloudSWE

private typealias S = ConversationSamples

/// `ConversationStore` against a scripted feed and a test clock: no network and no real waiting.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct ConversationStoreTests {
    let feed = ConversationScriptedFeed()
    let clock = ConversationTestClock()
    let ref = ConversationRef(session: SessionID("0b9a5c1e-7d2f-4e8a-9b3c-5d6e7f8a9b0c"), conversation: ConversationID("1"))

    /// A started store that has applied the fixture snapshot (entries 3, 4 and 5) and is watching for silence.
    private func liveStore() async throws -> ConversationStore {
        let store = ConversationStore(feed: feed, conversation: ref, clock: clock)
        store.start()
        feed.send(.snapshot(try S.snapshot()))
        try await eventually { store.connection == .live && clock.waits == [.seconds(30)] }
        return store
    }

    @Test func startOpensWithoutACursorAndShowsTheSnapshot() async throws {
        let store = ConversationStore(feed: feed, conversation: ref, clock: clock)
        #expect(store.connection == .idle)
        store.start()
        #expect(store.connection == .connecting)
        #expect(feed.opened.map(\.resume) == [.fresh])
        #expect(feed.opened.first?.conversation == ref)

        let snapshot = try S.snapshot()
        feed.send(.snapshot(snapshot))
        try await eventually { store.connection == .live }
        #expect(store.session == snapshot.session)
        #expect(store.entries == snapshot.history.entries)
        #expect(store.live == snapshot.live)
        #expect(store.canLoadOlder)
    }

    // MARK: Rule 4: about 30 seconds without any event means the connection is dead

    @Test func twentyNineSecondsOfSilenceDoNothing() async throws {
        let store = try await liveStore()
        clock.advance(by: .seconds(29))
        await settle()
        #expect(feed.opened.count == 1)
        #expect(store.connection == .live)
    }

    @Test func thirtySecondsOfSilenceCloseAndReopenTheStream() async throws {
        let store = try await liveStore()
        clock.advance(by: .seconds(30))
        try await eventually { feed.opened.count == 2 }
        try await eventually { feed.wasCancelled(0) }
        #expect(feed.opened[1].resume == .lastEventID("5"))
        #expect(store.connection == .reconnecting)

        feed.send(.session(try S.session()))
        try await eventually { store.connection == .live }
    }

    @Test func anyEventRestartsTheSilenceLimit() async throws {
        let store = try await liveStore()
        defer { withExtendedLifetime(store) {} }
        for message in [StreamMessage.session(try S.session()), StreamMessage(id: nil, event: try S.unknownEvent())] {
            clock.advance(by: .seconds(20))
            feed.send(message)
            try await eventually { clock.waits == [.seconds(30)] }
        }
        clock.advance(by: .seconds(29))
        await settle()
        #expect(feed.opened.count == 1)
        clock.advance(by: .seconds(1))
        try await eventually { feed.opened.count == 2 }
    }

    // MARK: Rules 5 and 8: reconnecting

    @Test func aDroppedStreamReconnectsWithTheLastIDAfterAGrowingBackoff() async throws {
        let store = try await liveStore()
        feed.send(.entries(after: "5", [try S.message("6")]))
        try await eventually { store.entries.count == 4 }

        let backoff: [Duration] = [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(15)]
        for (attempt, delay) in backoff.enumerated() {
            feed.fail(ServiceError.noAnswer)
            try await eventually { clock.waits == [delay] }
            clock.advance(by: delay - .milliseconds(1))
            await settle()
            #expect(feed.opened.count == attempt + 1, "too early after \(delay)")
            clock.advance(by: .milliseconds(1))
            try await eventually { feed.opened.count == attempt + 2 }
            #expect(feed.opened.last?.resume == .lastEventID("6"))
        }

        // A connection that delivers two events resets the backoff.
        feed.send(.session(try S.session()))
        feed.send(.session(try S.session()))
        try await eventually { store.connection == .live }
        try await eventually { clock.waits == [.seconds(30)] }
        feed.fail(ServiceError.noAnswer)
        try await eventually { clock.waits == [.seconds(1)] }
        clock.advance(by: .seconds(1))
        try await eventually { feed.opened.count == backoff.count + 2 }
    }

    @Test func aStreamTheServerEndsIsReopenedToo() async throws {
        let store = try await liveStore()
        defer { withExtendedLifetime(store) {} }
        feed.opened[0].continuation.finish()
        try await eventually { clock.waits == [.seconds(1)] }
        clock.advance(by: .seconds(1))
        try await eventually { feed.opened.count == 2 }
        #expect(feed.opened[1].resume == .lastEventID("5"))
    }

    @Test func aGapReconnectsAtOnceWithTheLastID() async throws {
        let store = try await liveStore()
        feed.send(.entries(after: "4", [try S.message("6")]))
        try await eventually { feed.opened.count == 2 }
        #expect(feed.opened[1].resume == .lastEventID("5"))
        #expect(store.connection == .reconnecting)
        try await eventually { feed.wasCancelled(0) }
        #expect(store.entries.map(\.id.rawValue) == ["3", "4", "5"])
    }

    // MARK: Rule 6

    @Test func holdingAnUncertainToolEntryReconnectsWithoutACursor() async throws {
        let store = try await liveStore()
        feed.send(.entries(after: "5", [try S.tool("6", try S.uncertain())]))
        try await eventually { store.entries.count == 4 }
        feed.fail(ServiceError.noAnswer)
        try await eventually { clock.waits == [.seconds(1)] }
        clock.advance(by: .seconds(1))
        try await eventually { feed.opened.count == 2 }
        #expect(feed.opened[1].resume == .fresh)
    }

    // MARK: Rule 10

    @Test func aRewindSwitchesToTheNewConversationsStream() async throws {
        let store = try await liveStore()
        feed.send(.session(try S.session(active: "2")))
        try await eventually { feed.opened.count == 2 }
        try await eventually { feed.wasCancelled(0) }
        #expect(feed.opened[1].conversation == ConversationRef(session: ref.session, conversation: ConversationID("2")))
        #expect(feed.opened[1].resume == .fresh)
        #expect(store.conversation.conversation == ConversationID("2"))
        #expect(store.connection == .connecting)

        // Events still queued on the old stream are not applied.
        feed.opened[0].continuation.yield(.entries(after: "5", [try S.message("6")]))
        feed.send(.snapshot(try S.snapshot(conversation: "2", entries: [try S.message("4"), try S.message("9")])))
        try await eventually { store.connection == .live && store.entries.map(\.id.rawValue) == ["4", "9"] }
    }

    @Test func aRewindThisAppMadeContinuesAfterTheCut() async throws {
        let store = ConversationStore(feed: feed, conversation: ref, clock: clock)
        store.start()
        feed.send(.snapshot(try S.snapshot(entries: try (1...6).map { try S.message(String($0)) })))
        try await eventually { store.entries.count == 6 }

        let receipt = try S.fixture(RewindReceipt.self, "RewindReceipt.json")  // moves to conversation 231
        store.rewound(receipt, before: EntryID("5"))
        feed.send(.session(try S.session(active: "231")))
        try await eventually { feed.opened.count == 2 }
        #expect(feed.opened[1].conversation.conversation == ConversationID("231"))
        #expect(feed.opened[1].resume == .after(EntryID("4")))
        #expect(store.entries.map(\.id.rawValue) == ["1", "2", "3", "4"])
    }

    // MARK: Rule 9

    @Test func loadOlderFetchesOnePageAtATime() async throws {
        let store = try await liveStore()
        let cursor = try #require(store.state.nextCursor)
        let first = Task { await store.loadOlder() }
        try await eventually { feed.historyAsked.count == 1 }
        #expect(store.isLoadingOlder)
        #expect(!store.canLoadOlder)

        await store.loadOlder()  // returns at once: one is already loading
        #expect(feed.historyAsked.count == 1)
        #expect(feed.historyAsked[0].cursor == cursor)

        feed.answerHistory(.success(HistoryResponse(entries: [try S.message("1"), try S.message("2")], nextCursor: nil)))
        await first.value
        #expect(store.entries.map(\.id.rawValue) == ["1", "2", "3", "4", "5"])
        #expect(!store.isLoadingOlder)
        #expect(!store.canLoadOlder)
    }

    @Test func aFailedPageLeavesTheTranscriptAndCanBeAskedAgain() async throws {
        let store = try await liveStore()
        let load = Task { await store.loadOlder() }
        try await eventually { feed.historyAsked.count == 1 }
        feed.answerHistory(.failure(ServiceError.noAnswer))
        await load.value
        #expect(store.entries.count == 3)
        #expect(store.canLoadOlder)
    }

    /// The transcript's spinner asks from a task SwiftUI replaces when the connection changes. The task it cancels
    /// must not take the read with it, and a read that fails after the new task asked is made again: the new task
    /// found one on its way and started nothing, so nothing else would.
    @Test func aPageAskedForTwiceSurvivesItsFirstCallerAndIsReadAgainWhenItFails() async throws {
        let store = try await liveStore()
        let first = Task { await store.loadOlder() }
        try await eventually { feed.historyAsked.count == 1 }
        first.cancel()
        await store.loadOlder()
        #expect(feed.historyAsked.count == 1)
        #expect(store.isLoadingOlder)

        feed.answerHistory(.failure(ServiceError.noAnswer))
        try await eventually { feed.historyAsked.count == 2 }
        #expect(feed.historyAsked[1].cursor == feed.historyAsked[0].cursor)
        feed.answerHistory(.success(HistoryResponse(entries: [try S.message("1"), try S.message("2")], nextCursor: nil)))
        await first.value
        #expect(store.entries.map(\.id.rawValue) == ["1", "2", "3", "4", "5"])
        #expect(!store.isLoadingOlder)
    }

    // MARK: Stopping

    @Test func stopCancelsTheStreamAndStartResumesWithTheLastID() async throws {
        let store = try await liveStore()
        store.stop()
        #expect(store.connection == .idle)
        try await eventually { feed.wasCancelled(0) && clock.sleeping == 0 }
        clock.advance(by: .seconds(60))
        await settle()
        #expect(feed.opened.count == 1)

        store.start()
        #expect(feed.opened.count == 2)
        #expect(feed.opened[1].resume == .lastEventID("5"))
        #expect(store.entries.count == 3)
    }

    @Test func signedOutStopsTheStore() async throws {
        let store = try await liveStore()
        feed.fail(ServiceError.signedOut)
        try await eventually { store.connection == .signedOut }
        try await eventually { clock.sleeping == 0 }
        clock.advance(by: .seconds(60))
        store.start()
        await settle()
        #expect(feed.opened.count == 1)
        #expect(store.connection == .signedOut)
    }

    @Test func releasingTheStoreCancelsItsStream() async throws {
        var store: ConversationStore? = try await liveStore()
        weak let released = store
        store = nil
        try await eventually { released == nil && feed.wasCancelled(0) && clock.sleeping == 0 }
    }

    @Test func aConnectionThatDropsAfterOneEventKeepsBackingOff() async throws {
        let store = try await liveStore()
        defer { withExtendedLifetime(store) {} }
        // Each new connection sends its first event and drops: the wait keeps growing, never a loop every second.
        for (attempt, delay) in [Duration.seconds(1), .seconds(2), .seconds(4)].enumerated() {
            feed.fail(ServiceError.noAnswer)
            try await eventually { clock.waits == [delay] }
            clock.advance(by: delay)
            try await eventually { feed.opened.count == attempt + 2 }
            feed.send(.session(try S.session()))
            try await eventually { store.connection == .live }
        }
    }

    // MARK: Foreground, network changes and refusals

    @Test func reconnectDropsTheStreamAndOpensANewOneFromTheLastID() async throws {
        let store = try await liveStore()
        store.reconnect()
        #expect(feed.opened.count == 2)
        #expect(feed.opened[1].resume == .lastEventID("5"))
        #expect(store.connection == .reconnecting)
        try await eventually { feed.wasCancelled(0) }
        feed.send(.session(try S.session()))
        try await eventually { store.connection == .live }
    }

    @Test func reconnectTakesASnapshotWhileAnUncertainToolIsHeld() async throws {
        let store = try await liveStore()
        feed.send(.entries(after: "5", [try S.tool("6", try S.uncertain())]))
        try await eventually { store.entries.count == 4 }
        store.reconnect()
        #expect(feed.opened.last?.resume == .fresh)
    }

    @Test func reconnectDoesNothingWhileStopped() async throws {
        let store = try await liveStore()
        store.stop()
        store.reconnect()
        store.foregrounded()
        #expect(feed.opened.count == 1)
        #expect(store.connection == .idle)
    }

    @Test func comingBackToTheForegroundSkipsTheRestOfABackoff() async throws {
        let store = try await liveStore()
        feed.send(.entries(after: "5", [try S.message("6")]))
        try await eventually { store.entries.count == 4 }
        for _ in 0..<3 {
            feed.fail(ServiceError.noAnswer)
            try await eventually { !clock.waits.isEmpty && clock.waits != [.seconds(30)] }
            clock.advance(by: clock.waits[0])
            try await eventually { clock.waits == [.seconds(30)] }
        }
        feed.fail(ServiceError.noAnswer)
        try await eventually { clock.waits == [.seconds(8)] }

        store.foregrounded()
        #expect(feed.opened.count == 5)
        #expect(feed.opened[4].resume == .lastEventID("6"))
        try await eventually { clock.waits == [.seconds(30)] }
    }

    @Test func comingBackToTheForegroundLeavesALiveStreamAlone() async throws {
        let store = try await liveStore()
        store.foregrounded()
        await settle()
        #expect(feed.opened.count == 1)
        #expect(store.connection == .live)
    }

    @Test func aRefusalStopsTheStoreUntilStartedAgain() async throws {
        let store = try await liveStore()
        let message = "That conversation doesn't exist in this session."
        feed.fail(ServiceError.api(code: .known(.conversationNotFound), message: message, status: 404))
        try await eventually { store.connection == .refused(message) }
        try await eventually { clock.sleeping == 0 }
        clock.advance(by: .seconds(60))
        await settle()
        #expect(feed.opened.count == 1)

        store.start()
        #expect(feed.opened.count == 2)
        #expect(feed.opened[1].resume == .lastEventID("5"))
    }

    @Test func aServerErrorIsRetriedNotRefused() async throws {
        let store = try await liveStore()
        feed.fail(ServiceError.api(code: .known(.internalError), message: "Something went wrong.", status: 500))
        try await eventually { clock.waits == [.seconds(1)] }
        #expect(store.connection == .reconnecting)
    }

    // MARK: The gallery

    @Test func aStoreMadeFromASnapshotNeverConnects() async throws {
        let snapshot = try S.snapshot()
        let store = ConversationStore(snapshot: snapshot, connection: .reconnecting)
        store.start()
        await store.loadOlder()
        #expect(store.connection == .reconnecting)
        #expect(store.entries == snapshot.history.entries)
        #expect(store.conversation == ref)
        #expect(!store.canLoadOlder)
    }
}

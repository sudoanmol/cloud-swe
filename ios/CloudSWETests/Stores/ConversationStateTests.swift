import Foundation
import Testing

@testable import CloudSWE

private typealias S = ConversationSamples

/// The rules of "What a client does with the stream" in `protocol/README.md`, one or more tests each, replaying events
/// built from `protocol/fixtures` into `ConversationState`.
nonisolated struct ConversationStateTests {
    /// Starts from the fixture snapshot: entries 3, 4 and 5 of conversation 1, with a cursor to older ones.
    private func started() throws -> ConversationState {
        var state = ConversationState(conversation: ConversationID("1"))
        #expect(state.apply(.snapshot(try S.snapshot())) == .proceed)
        return state
    }

    private func ids(_ state: ConversationState) -> [String] { state.entries.map(\.id.rawValue) }

    // MARK: Rule 1: what is held

    @Test func aSnapshotFillsEveryPart() throws {
        let snapshot = try S.snapshot()
        let state = try started()
        #expect(state.session == snapshot.session)
        #expect(state.entries == snapshot.history.entries)
        #expect(state.nextCursor == snapshot.history.nextCursor)
        #expect(state.live == snapshot.live)
        #expect(state.lastId == "5")
        #expect(state == ConversationState(snapshot: snapshot))
    }

    // MARK: Rule 2: `lastId` moves only on an event with an `id:`

    @Test func lastIdMovesOnlyWithAnIDLine() throws {
        var state = try started()
        _ = state.apply(.live(try S.live()))
        _ = state.apply(.session(try S.session(title: "Renamed")))
        #expect(state.lastId == "5")

        _ = state.apply(.entries(after: "5", [try S.message("6")]))
        #expect(state.lastId == "6")

        // A snapshot of an empty conversation sends an empty `id:`, which means none.
        _ = state.apply(.snapshot(try S.snapshot(entries: [])))
        #expect(state.lastId.isEmpty)
    }

    // MARK: Rule 3: a snapshot replaces the session, tail, cursor and live layer, and keeps older pages

    @Test func aSnapshotReplacesTheTailAndKeepsOlderPagesFetched() throws {
        var state = try started()
        state.prepend(HistoryResponse(entries: [try S.message("1"), try S.message("2")], nextCursor: nil),
                      requestedWith: Cursor("eyJzZXNzaW9uSWQiOiIuLi4ifQ"))
        _ = state.apply(.entries(after: "5", [try S.message("6"), try S.message("7")]))
        #expect(ids(state) == ["1", "2", "3", "4", "5", "6", "7"])

        let renamed = try S.session(title: "Renamed")
        let tail = [try S.message("4", "four, again"), try S.message("5"), try S.message("6"), try S.message("8")]
        _ = state.apply(.snapshot(try S.snapshot(session: renamed, entries: tail, cursor: "c4", live: .idle)))

        #expect(ids(state) == ["1", "2", "3", "4", "5", "6", "8"])
        #expect(state.entries[3] == tail[0])
        #expect(state.session == renamed)
        #expect(state.live == .idle)
        #expect(state.lastId == "8")
        // The held pages reach the conversation's first entry, so nothing is older.
        #expect(state.nextCursor == nil)
    }

    @Test func aSnapshotOverlappingTheTailKeepsTheCursorBeforeTheHeldEntries() throws {
        var state = try started()
        _ = state.apply(.snapshot(try S.snapshot(entries: [try S.message("4"), try S.message("5")], cursor: "c4")))
        #expect(ids(state) == ["3", "4", "5"])
        #expect(state.nextCursor == Cursor("eyJzZXNzaW9uSWQiOiIuLi4ifQ"))
    }

    @Test func aSnapshotAfterAGapReplacesWhatIsHeld() throws {
        var state = try started()
        _ = state.apply(.snapshot(try S.snapshot(entries: [try S.message("200"), try S.message("201")], cursor: "c200")))
        #expect(ids(state) == ["200", "201"])
        #expect(state.nextCursor == Cursor("c200"))
    }

    // MARK: Rule 5: the gap check, then replace by ID and append

    @Test func entriesApplyOnlyAfterMatchingLastIDAndReconnectOnGap() throws {
        var state = try started()
        let before = state
        let gap = try Self.fixtureEntries()  // `after: "4"` while "5" is held
        #expect(state.apply(gap) == .reconnect(.lastEventID("5")))
        #expect(state == before)
        #expect(state.apply(.entries(after: nil, [try S.message("6")])) == .reconnect(.lastEventID("5")))
        #expect(state.apply(.entries(after: "5", [try S.message("6")])) == .proceed)
        #expect(ids(state) == ["3", "4", "5", "6"])

        var empty = ConversationState(conversation: ConversationID("1"))
        _ = empty.apply(.snapshot(try S.snapshot(entries: [])))
        #expect(empty.apply(.entries(after: nil, [try S.message("1")])) == .proceed)
        #expect(ids(empty) == ["1"])

        // `SessionEvent.entries.json` sends entry 5 after 4: a client holding 3 and 4 appends it.
        let snapshot = try S.snapshot()
        var partial = ConversationState(snapshot: try S.snapshot(entries: Array(snapshot.history.entries.prefix(2))))
        #expect(partial.apply(gap) == .proceed)
        #expect(partial.entries == snapshot.history.entries)
    }

    @Test func anOldIDComesAgainAndReplacesTheHeldEntryInPlace() throws {
        var state = try started()
        let failed = try S.tool("5", .failed(ToolOutcome.Failed(message: "Exit code 1", output: "1 failed")))
        let next = try S.message("6")
        _ = state.apply(.entries(after: "5", [failed, next]))
        #expect(ids(state) == ["3", "4", "5", "6"])
        #expect(state.entries[2] == failed)

        // Only a held entry changed: the `id:` stays the newest held.
        let succeeded = try S.tool("5", .succeeded(output: "12 passed"))
        _ = state.apply(.entries(after: "6", [succeeded], id: "6"))
        #expect(state.entries[2] == succeeded)
        #expect(state.lastId == "6")
    }

    @Test func anIDTwiceInOneBatchKeepsItsLastEntry() throws {
        var state = try started()
        let last = try S.message("6", "second")
        _ = state.apply(.entries(after: "5", [try S.message("6", "first"), last, try S.message("7")]))
        #expect(ids(state) == ["3", "4", "5", "6", "7"])
        #expect(state.entries[3] == last)
    }

    // MARK: Rule 6: an uncertain tool entry makes the next reconnect fresh

    @Test func holdingAnUncertainToolEntryReconnectsWithoutACursor() throws {
        var state = try started()
        _ = state.apply(.entries(after: "5", [try S.tool("6", try S.uncertain())]))
        #expect(state.holdsUncertainTool)
        #expect(state.resume == .fresh)
        #expect(state.apply(.entries(after: "1", [try S.message("9")])) == .reconnect(.fresh))

        _ = state.apply(.entries(after: "6", [try S.tool("6", .succeeded(output: nil))], id: "6"))
        #expect(!state.holdsUncertainTool)
        #expect(state.resume == .lastEventID("6"))
    }

    @Test func aSnapshotDropsAnOlderPageHoldingAnUncertainTool() throws {
        var state = try started()
        state.prepend(
            HistoryResponse(entries: [try S.message("1"), try S.tool("2", try S.uncertain())], nextCursor: nil),
            requestedWith: Cursor("eyJzZXNzaW9uSWQiOiIuLi4ifQ"))
        #expect(state.holdsUncertainTool)

        // The snapshot's tail starts at a held entry, but what is held before it can't be trusted: it is fetched again.
        _ = state.apply(.snapshot(try S.snapshot(entries: [try S.message("3"), try S.message("4")], cursor: "c3")))
        #expect(ids(state) == ["3", "4"])
        #expect(state.nextCursor == Cursor("c3"))
        #expect(!state.holdsUncertainTool)
        #expect(state.resume == .lastEventID("4"))
    }

    // MARK: Rule 7: live replaces the live layer whole

    @Test func liveReplacesTheLiveLayerWhole() throws {
        var state = try started()
        let streaming = LiveState(
            message: LiveState.Message(createdAt: .now, content: [.text("Looking")]), tools: [], toolsTruncated: true)
        _ = state.apply(.live(streaming))
        #expect(state.live == streaming)
        _ = state.apply(.live(.idle))
        #expect(state.live == .idle)
        #expect(ids(state) == ["3", "4", "5"])
    }

    /// The server sends a message's entry, then the live layer without it. The entry carries the time the live message
    /// started, so the state knows the two are one message and the transcript keeps one row for it (ANM-63).
    @Test func anAnswerThatStreamedIsMarkedWhenItsEntryArrives() throws {
        var state = try started()
        let start = Date(timeIntervalSince1970: 1_800_000_000.123)
        _ = state.apply(.live(LiveState(message: .init(createdAt: start, content: [.text("Done.")]), tools: [], toolsTruncated: false)))
        let answer = Sample.assistant("Done.", id: "6", at: start)
        // A message that started at another time, such as one from before this app watched, is not marked.
        let other = Sample.assistant("Earlier.", id: "7", at: start.addingTimeInterval(-60))
        _ = state.apply(.entries(after: "5", [answer, other]))
        _ = state.apply(.live(.idle))
        #expect(state.streamed == ["6": start])
    }

    // MARK: Rule 9: older pages prepend, deduplicated, and the cursor moves back

    @Test func anOlderPagePrependsWithoutDuplicatesAndMovesTheCursor() throws {
        var state = try started()
        let cursor = try #require(state.nextCursor)
        let page = HistoryResponse(
            entries: [try S.message("1"), try S.message("2"), try S.message("3", "an older copy")],
            nextCursor: Cursor("c1"))
        state.prepend(page, requestedWith: cursor)
        #expect(ids(state) == ["1", "2", "3", "4", "5"])
        #expect(state.entries[2] == (try S.snapshot()).history.entries[0])
        #expect(state.nextCursor == Cursor("c1"))

        // Appending leaves the cursor right: it points before the first held entry.
        _ = state.apply(.entries(after: "5", [try S.message("6")]))
        #expect(state.nextCursor == Cursor("c1"))
    }

    @Test func aPageForACursorThatMovedIsIgnored() throws {
        var state = try started()
        let stale = try #require(state.nextCursor)
        _ = state.apply(.snapshot(try S.snapshot(entries: [try S.message("200")], cursor: "c200")))
        state.prepend(HistoryResponse(entries: [try S.message("1")], nextCursor: nil), requestedWith: stale)
        #expect(ids(state) == ["200"])
        #expect(state.nextCursor == Cursor("c200"))
    }

    // MARK: Rule 10: a different active conversation means a rewind

    @Test func aSessionOnAnotherConversationSwitchesWithoutACursor() throws {
        var state = try started()
        let next = state.apply(.session(try S.session(active: "2")))
        #expect(next == .switchConversation(.init(conversation: ConversationID("2"), resume: .fresh, dropped: [])))
        #expect(state.conversation == ConversationID("2"))
        #expect(state.lastId.isEmpty)
        // The old conversation's cursor does not work in the new one.
        #expect(state.nextCursor == nil)

        // The new conversation's snapshot replaces the entries: the held ones can't be paged back from.
        let tail = [try S.message("4"), try S.message("9", "Files were not reverted")]
        _ = state.apply(.snapshot(try S.snapshot(conversation: "2", entries: tail, cursor: "c2")))
        #expect(ids(state) == ["4", "9"])
        #expect(state.nextCursor == Cursor("c2"))

        var fromSnapshot = try started()
        let moved = try S.snapshot(conversation: "1", session: try S.session(active: "2"), entries: [try S.message("5")])
        #expect(fromSnapshot.apply(.snapshot(moved))
            == .switchConversation(.init(conversation: ConversationID("2"), resume: .fresh, dropped: [])))
    }

    @Test func aKnownCutDropsTheCutEntriesAndContinuesAfterTheNewestLeft() throws {
        var state = ConversationState(conversation: ConversationID("1"))
        let held = try (1...6).map { try S.message(String($0)) }
        _ = state.apply(.snapshot(try S.snapshot(entries: held)))

        state.expectRewind(to: ConversationID("2"), cut: EntryID("5"))
        let next = state.apply(.session(try S.session(active: "2")))
        #expect(next == .switchConversation(.init(
            conversation: ConversationID("2"), resume: .after(EntryID("4")), dropped: [EntryID("5"), EntryID("6")])))
        #expect(ids(state) == ["1", "2", "3", "4"])
        #expect(state.lastId == "4")

        // The new stream continues after 4 with the notice the rewind adds.
        #expect(state.apply(.entries(after: "4", [try S.message("7", "Files were not reverted")])) == .proceed)
        #expect(ids(state) == ["1", "2", "3", "4", "7"])
    }

    @Test func aKnownCutWithOlderEntriesMissingStillTakesASnapshot() throws {
        var state = try started()  // has a cursor to older entries, issued by conversation 1
        state.expectRewind(to: ConversationID("2"), cut: EntryID("5"))
        let next = state.apply(.session(try S.session(active: "2")))
        #expect(next == .switchConversation(.init(conversation: ConversationID("2"), resume: .fresh, dropped: [EntryID("5")])))
        #expect(ids(state) == ["3", "4"])
    }

    @Test func anUnknownCutKeepsTheSharedEntriesWhenTheSnapshotJoinsThem() throws {
        var state = ConversationState(conversation: ConversationID("1"))
        _ = state.apply(.snapshot(try S.snapshot(entries: try (1...7).map { try S.message(String($0)) })))
        _ = state.apply(.session(try S.session(active: "2")))

        // Cut before 6; the new conversation's newest page starts at 3.
        let tail = [try S.message("3"), try S.message("4"), try S.message("5"), try S.message("9")]
        _ = state.apply(.snapshot(try S.snapshot(conversation: "2", entries: tail, cursor: "c2")))
        #expect(ids(state) == ["1", "2", "3", "4", "5", "9"])
        #expect(state.nextCursor == nil)
    }

    @Test func aRewindExpectedForAnotherConversationIsNotUsed() throws {
        var state = ConversationState(conversation: ConversationID("1"))
        _ = state.apply(.snapshot(try S.snapshot(entries: try (1...3).map { try S.message(String($0)) })))
        state.expectRewind(to: ConversationID("7"), cut: EntryID("2"))
        let next = state.apply(.session(try S.session(active: "2")))
        #expect(next == .switchConversation(.init(conversation: ConversationID("2"), resume: .fresh, dropped: [])))
        #expect(ids(state) == ["1", "2", "3"])
    }

    // MARK: Unknown events

    @Test func anUnknownEventIsIgnored() throws {
        var state = try started()
        let before = state
        #expect(state.apply(StreamMessage(id: "99", event: try S.unknownEvent())) == .proceed)
        #expect(state == before)
    }

    // MARK: Helpers

    private static func fixtureEntries() throws -> StreamMessage {
        let event = try S.fixture(SessionEvent.self, "SessionEvent.entries.json")
        return StreamMessage(id: "5", event: event)
    }
}

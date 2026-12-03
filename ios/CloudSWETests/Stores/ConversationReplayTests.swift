import Foundation
import Testing

@testable import CloudSWE

private typealias S = ConversationSamples

/// The property `server/test/event-stream.ts` holds the server to: applying every event to the first snapshot gives
/// exactly what a fresh snapshot at that point would. Each sequence ends with the snapshot the server would then send.
nonisolated struct ConversationReplayTests {
    struct Replay: CustomTestStringConvertible, Sendable {
        let name: String
        let events: @Sendable () throws -> [StreamMessage]
        let expected: @Sendable () throws -> Snapshot

        var testDescription: String { name }
    }

    static let cursor = "eyJzZXNzaW9uSWQiOiIuLi4ifQ"

    static let replays: [Replay] = [
        Replay(
            name: "a run: live text, a tool that changes outcome, the reply, then idle",
            events: {
                let running = LiveState(
                    message: LiveState.Message(createdAt: .now, content: [.text("Running the tests")]),
                    tools: [], toolsTruncated: false)
                return [
                    .live(running),
                    .entries(after: "5", [try S.message("6", "Running the tests")]),
                    .session(try S.session(title: "Fix the login bug")),
                    .entries(after: "6", [try S.tool("7", try S.uncertain())]),
                    .entries(after: "7", [try S.tool("7", .succeeded(output: "ok")), try S.message("8", "Done")]),
                    .live(.idle),
                    .session(try S.session(title: "Fixed the login bug")),
                ]
            },
            expected: {
                let base = try S.snapshot()
                return try S.snapshot(
                    session: try S.session(title: "Fixed the login bug"),
                    entries: base.history.entries + [
                        try S.message("6", "Running the tests"), try S.tool("7", .succeeded(output: "ok")),
                        try S.message("8", "Done"),
                    ],
                    cursor: cursor, live: .idle)
            }
        ),
        Replay(
            name: "a reset snapshot in the middle, then more entries",
            events: {
                let reset = try S.snapshot(
                    entries: [try S.message("4"), try S.message("5"), try S.message("6")], cursor: cursor)
                return [
                    .entries(after: "5", [try S.message("6")]),
                    .snapshot(reset),
                    .entries(after: "6", [try S.message("7")]),
                    .live(try S.live()),
                ]
            },
            expected: {
                try S.snapshot(
                    entries: [try S.message("4"), try S.message("5"), try S.message("6"), try S.message("7")],
                    cursor: cursor, live: try S.live())
            }
        ),
        Replay(
            name: "a tool entry sent again with only its outcome changed",
            events: {
                [
                    .entries(after: "5", [try S.tool("5", .interrupted(.init(reason: "Stopped", output: nil)))], id: "5"),
                    .entries(after: "5", [try S.message("6")]),
                    .entries(after: "6", [try S.tool("5", .succeeded(output: "12 passed"))], id: "6"),
                ]
            },
            expected: {
                let base = try S.snapshot()
                return try S.snapshot(
                    entries: Array(base.history.entries.prefix(2)) + [
                        try S.tool("5", .succeeded(output: "12 passed")), try S.message("6"),
                    ],
                    cursor: cursor)
            }
        ),
        Replay(
            name: "every fixture event in protocol order",
            events: {
                try ["SessionEvent.live.json", "SessionEvent.session.json"].map {
                    StreamMessage(id: nil, event: try S.fixture(SessionEvent.self, $0))
                } + [.entries(after: "5", [try S.message("6")])]
            },
            expected: {
                let base = try S.snapshot()
                return try S.snapshot(
                    session: try S.fixture(Session.self, "Session.json"),
                    entries: base.history.entries + [try S.message("6")], cursor: cursor, live: try S.live())
            }
        ),
    ]

    @Test(arguments: replays)
    func replayingEventsGivesTheFreshSnapshot(_ replay: Replay) throws {
        var state = try ConversationState(snapshot: S.snapshot())
        for message in try replay.events() {
            #expect(state.apply(message) == .proceed)
        }
        // As `sameState` in `server/test/event-stream.ts`: the client may hold older entries than the snapshot's page,
        // so its newest ones are compared.
        let expected = try replay.expected()
        let fresh = ConversationState(snapshot: expected)
        #expect(state.conversation == fresh.conversation)
        #expect(state.session == fresh.session)
        #expect(Array(state.entries.suffix(fresh.entries.count)) == fresh.entries)
        #expect(state.live == fresh.live)
        #expect(state.lastId == fresh.lastId)
    }
}

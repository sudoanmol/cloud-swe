import Foundation
import Testing

@testable import CloudSWE

struct EventStreamTests {
    private let conversation = ConversationRef(session: SessionID("s1"), conversation: ConversationID("1"))
    private let path = "/v1/sessions/s1/conversations/1/events"

    /// A fixture as one SSE frame, its pretty-printed JSON spread over many `data:` lines.
    private func frame(_ name: String, kind: String, id: String?) throws -> String {
        let json = String(decoding: try Fixtures.data(name), as: UTF8.self)
        let data = json.split(separator: "\n", omittingEmptySubsequences: false).map { "data: \($0)\n" }.joined()
        return "event: \(kind)\n" + (id.map { "id: \($0)\n" } ?? "") + data + "\n"
    }

    /// Reads the stream to its end: the messages before it ended, and the error it ended with.
    private func drain(
        _ stream: AsyncThrowingStream<StreamMessage, any Error>
    ) async -> (messages: [StreamMessage], error: (any Error)?) {
        var messages: [StreamMessage] = []
        do {
            for try await message in stream { messages.append(message) }
            return (messages, nil)
        } catch {
            return (messages, error)
        }
    }

    @Test(arguments: [
        (StreamResume.fresh, nil as String?, ""),
        (.lastEventID("41"), "41", ""),
        (.after(EntryID("e 7")), nil, "?after=e%207"),
    ])
    func opensTheStreamAsTheResumeSays(_ resume: StreamResume, lastEventID: String?, query: String) async throws {
        let server = StubServer(always: .events([]))
        _ = await drain(server.client().events(of: conversation, resume: resume))

        let request = try #require(server.requests.only)
        #expect(request.method == "GET")
        #expect(request.target == path + query)
        #expect(request.header("Accept") == "text/event-stream")
        #expect(request.header("Authorization") == "Bearer test-token")
        #expect(request.header("Last-Event-ID") == lastEventID)
        #expect(request.timeout >= 60 * 60 * 24)
    }

    @Test func yieldsEachEventWithItsId() async throws {
        let chunks = [
            try frame("SessionEvent.snapshot.json", kind: "snapshot", id: ""),
            ": heartbeat comment\n\n",
            try frame("SessionEvent.entries.json", kind: "entries", id: "e5"),
            try frame("SessionEvent.live.json", kind: "live", id: nil),
            try frame("SessionEvent.session.json", kind: "session", id: nil),
        ]
        // Split the bytes mid-frame, as a network would.
        let bytes = Data(chunks.joined().utf8)
        let pieces = stride(from: 0, to: bytes.count, by: 333).map { bytes[$0..<min($0 + 333, bytes.count)] }
        let server = StubServer(always: StubReply(headers: ["Content-Type": "text/event-stream"], chunks: pieces))

        let (messages, error) = await drain(server.client().events(of: conversation, resume: .fresh))

        #expect(messages == [
            StreamMessage(id: "", event: try fixture("SessionEvent.snapshot.json")),
            StreamMessage(id: "e5", event: try fixture("SessionEvent.entries.json")),
            StreamMessage(id: nil, event: try fixture("SessionEvent.live.json")),
            StreamMessage(id: nil, event: try fixture("SessionEvent.session.json")),
        ])
        #expect(error as? ServiceError == .noAnswer)
    }

    @Test func skipsAFrameOfAnUnknownKindItCantRead() async throws {
        let server = StubServer(always: .events([
            "event: future\ndata: {not json\n\n",
            #"event: novel\#ndata: { "kind": "novel", "x": 1 }\#n\#n"#,
            try frame("SessionEvent.session.json", kind: "session", id: "3"),
        ]))
        let (messages, _) = await drain(server.client().events(of: conversation, resume: .fresh))
        #expect(messages.map(\.id) == [nil, "3"])
        #expect(messages.first?.event == .unknown("novel"))
    }

    @Test(arguments: ["snapshot", "entries", "session", "live"])
    func aKnownEventItCantReadEndsTheStream(_ kind: String) async throws {
        let server = StubServer(always: .events([
            try frame("SessionEvent.session.json", kind: "session", id: "1"),
            "event: \(kind)\ndata: { \"kind\": \"\(kind)\" }\n\n",
            try frame("SessionEvent.session.json", kind: "session", id: "3"),
        ]))
        let (messages, error) = await drain(server.client().events(of: conversation, resume: .fresh))
        #expect(messages.map(\.id) == ["1"])
        #expect(error as? ServiceError == .badAnswer(status: 200))
    }

    @Test func aDroppedConnectionEndsWithNoAnswer() async throws {
        let server = StubServer(always: .events([try frame("SessionEvent.session.json", kind: "session", id: "1")], end: .fail(.networkConnectionLost)))
        let (messages, error) = await drain(server.client().events(of: conversation, resume: .fresh))
        #expect(messages.count == 1)
        #expect(error as? ServiceError == .noAnswer)
    }

    @Test func noConnectionEndsWithNoAnswer() async throws {
        let server = StubServer(always: .noAnswer())
        let (messages, error) = await drain(server.client().events(of: conversation, resume: .fresh))
        #expect(messages.isEmpty)
        #expect(error as? ServiceError == .noAnswer)
    }

    @Test func anErrorStatusEndsWithTheServiceError() async throws {
        let server = StubServer(always: .apiError("conversation_not_found", status: 404))
        let (_, error) = await drain(server.client().events(of: conversation, resume: .fresh))
        #expect(error as? ServiceError == .api(code: .known(.conversationNotFound), message: "Plain words.", status: 404))
    }

    /// An `ApiError` longer than the limit is cut, so it no longer reads as one.
    @Test func anErrorAnswerIsReadToAtMost64KB() async throws {
        for (length, isWhole) in [(60 * 1024, true), (64 * 1024, false)] {
            let message = String(repeating: "x", count: length)
            let server = StubServer(always: .apiError("conversation_not_found", status: 404, message: message))
            let (_, error) = await drain(server.client().events(of: conversation, resume: .fresh))
            #expect((error as? ServiceError)?.code == (isWhole ? .conversationNotFound : nil))
            #expect(isWhole || error as? ServiceError == .badAnswer(status: 404))
        }
    }

    @Test func aRefusedTokenEndsSignedOut() async throws {
        let refused = RefusedTokens()
        let server = StubServer(always: .apiError("unauthorized", status: 401))
        let (_, error) = await drain(server.client(token: "t", refused: refused.callback).events(of: conversation, resume: .fresh))
        #expect(error as? ServiceError == .signedOut)
        #expect(refused.all == ["t"])
    }

    @Test func endingTheConsumerClosesTheConnection() async throws {
        let server = StubServer(always: .events([try frame("SessionEvent.session.json", kind: "session", id: "1")], end: .hold))
        let stream = server.client().events(of: conversation, resume: .fresh)
        let consumer = Task {
            for try await _ in stream {}
        }
        try await waitUntil { !server.requests.isEmpty }
        consumer.cancel()
        try await waitUntil { server.stops == 1 }
        #expect(server.requests.count == 1)
    }

    @Test func breakingOutOfTheLoopClosesTheConnection() async throws {
        let server = StubServer(always: .events([try frame("SessionEvent.session.json", kind: "session", id: "1")], end: .hold))
        for try await message in server.client().events(of: conversation, resume: .fresh) {
            #expect(message.id == "1")
            break
        }
        try await waitUntil { server.stops == 1 }
    }
}

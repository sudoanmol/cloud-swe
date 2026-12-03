import Foundation
import Testing

@testable import CloudSWE

/// Every way a call can fail becomes a `ServiceError`, or `CancellationError` for a cancelled task.
struct APIClientErrorTests {
    private let sid = SessionID("s1")

    @Test func anApiErrorBodyKeepsItsCodeMessageAndStatus() async throws {
        let server = StubServer(always: .apiError("session_busy", status: 409, message: "The agent is busy."))
        await #expect(throws: ServiceError.api(code: .known(.sessionBusy), message: "The agent is busy.", status: 409)) {
            try await server.client().session(sid)
        }
    }

    @Test func anUnknownCodeIsKeptAsItsRawString() async throws {
        let server = StubServer(always: .apiError("brand_new", status: 422))
        await #expect(throws: ServiceError.api(code: .unknown("brand_new"), message: "Plain words.", status: 422)) {
            try await server.client().session(sid)
        }
    }

    @Test func aRefusedTokenSignsOut() async throws {
        let refused = RefusedTokens()
        let server = StubServer(always: .apiError("unauthorized", status: 401))
        await #expect(throws: ServiceError.signedOut) {
            try await server.client(token: "old", refused: refused.callback).session(sid)
        }
        #expect(refused.all == ["old"])
    }

    @Test func withoutATokenNothingIsSent() async throws {
        let refused = RefusedTokens()
        let server = StubServer(always: try .fixture("Session.json"))
        await #expect(throws: ServiceError.signedOut) {
            try await server.client(token: nil, refused: refused.callback).session(sid)
        }
        #expect(server.requests.isEmpty)
        #expect(refused.all.isEmpty)
    }

    @Test(arguments: [URLError.Code.notConnectedToInternet, .timedOut, .networkConnectionLost, .cannotFindHost])
    func noAnswerIsNoAnswer(_ code: URLError.Code) async throws {
        let server = StubServer(always: .noAnswer(code))
        await #expect(throws: ServiceError.noAnswer) { try await server.client().session(sid) }
    }

    @Test func aConnectionLostMidAnswerIsNoAnswer() async throws {
        var reply = try StubReply.fixture("Session.json")
        reply.chunks = [Data(reply.chunks[0].prefix(40))]
        reply.end = .fail(.networkConnectionLost)
        let server = StubServer(always: reply)
        await #expect(throws: ServiceError.noAnswer) { try await server.client().session(sid) }
    }

    @Test func anErrorPageThatIsntJSONIsABadAnswer() async throws {
        let server = StubServer(always: StubReply(status: 502, headers: ["Content-Type": "text/html"], chunks: [Data("<h1>Bad gateway</h1>".utf8)]))
        await #expect(throws: ServiceError.badAnswer(status: 502)) { try await server.client().session(sid) }
    }

    @Test func unreadableJSONIsABadAnswer() async throws {
        let server = StubServer(always: .json(#"{ "id": 7 }"#))
        await #expect(throws: ServiceError.badAnswer(status: 200)) { try await server.client().session(sid) }
    }

    @Test func anOperationReceiptOfAnotherActionIsABadAnswer() async throws {
        let server = StubServer(always: try .fixture("RewindReceipt.json"))
        await #expect(throws: ServiceError.badAnswer(status: 200)) {
            try await server.client().operation(OperationID("o1"), in: sid)
        }
    }

    @Test func anImageWithoutAContentTypeIsABadAnswer() async throws {
        let server = StubServer(always: StubReply(headers: [:], chunks: [Data([1, 2, 3])]))
        await #expect(throws: ServiceError.badAnswer(status: 200)) {
            try await server.client().attachment(AttachmentID("a1"), in: sid, original: false)
        }
    }

    @Test func cancellingTheTaskThrowsCancellation() async throws {
        let server = StubServer(always: StubReply(end: .hold))
        let call = Task { try await server.client().session(sid) }
        try await eventually { !server.requests.isEmpty }
        call.cancel()
        await #expect(throws: CancellationError.self) { try await call.value }
    }
}

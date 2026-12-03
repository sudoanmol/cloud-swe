import Foundation
import Synchronization
import Testing

@testable import CloudSWE

/// Sleeps that return at once and remember how long they were asked for.
nonisolated final class RecordedSleeps: Sendable {
    private let delays = Mutex<[Duration]>([])
    var all: [Duration] { delays.withLock { $0 } }

    var sleep: @Sendable (Duration) async throws -> Void {
        { delay in self.delays.withLock { $0.append(delay) } }
    }
}

struct RetryTests {
    private let conversation = ConversationRef(session: SessionID("s1"), conversation: ConversationID("1"))

    @Test func backsOffOneTwoFourEightThenEveryFifteenSeconds() async throws {
        let sleeps = RecordedSleeps()
        let attempts = Mutex(0)
        let answer = try await untilAnswered(sleep: sleeps.sleep) {
            let attempt = attempts.withLock { $0 += 1; return $0 }
            if attempt <= 7 { throw ServiceError.noAnswer }
            return attempt
        }
        #expect(answer == 8)
        #expect(sleeps.all == [1, 2, 4, 8, 15, 15, 15].map(Duration.seconds))
    }

    @Test func resendsTheSameBytesUntilAnswered() async throws {
        let count = Mutex(0)
        let server = StubServer { _ in
            switch count.withLock({ $0 += 1; return $0 }) {
            case 1: .noAnswer(.timedOut)
            case 2: .apiError("message_unconfirmed", status: 503)
            case 3: .noAnswer(.networkConnectionLost)
            default: try .fixture("OperationReceipt.json", status: 202)
            }
        }
        let client = server.client()
        let message = SubmitMessageRequest(operationId: OperationID.random(), mode: .steer, text: "Ünïcode ✓ and more", attachments: nil)
        let sleeps = RecordedSleeps()

        let receipt = try await untilAnswered(sleep: sleeps.sleep) { try await client.submitMessage(message, to: conversation) }

        #expect(receipt == (try fixture("OperationReceipt.json")))
        let bodies = server.requests.map(\.body)
        #expect(bodies.count == 4)
        #expect(Set(bodies).count == 1)
        #expect(Set(server.requests.map(\.target)).count == 1)
        #expect(sleeps.all == [1, 2, 4].map(Duration.seconds))
    }

    @Test(arguments: ["message_unconfirmed", "cancel_unconfirmed", "sandbox_creation_unconfirmed"])
    func retriesAnUnconfirmedOutcome(_ code: String) async throws {
        let count = Mutex(0)
        let server = StubServer { _ in
            count.withLock { $0 += 1; return $0 } == 1 ? .apiError(code, status: 503) : try .fixture("Session.json")
        }
        let client = server.client()
        _ = try await untilAnswered(sleep: RecordedSleeps().sleep) { try await client.session(SessionID("s1")) }
        #expect(server.requests.count == 2)
    }

    @Test(arguments: [
        StubReply.apiError("session_busy", status: 409),
        .apiError("sandbox_unreachable", status: 503),
        .apiError("unauthorized", status: 401),
        .json("not json", status: 500),
    ])
    func stopsOnARealAnswer(_ reply: StubReply) async throws {
        let server = StubServer(always: reply)
        let client = server.client()
        await #expect(throws: ServiceError.self) {
            try await untilAnswered(sleep: RecordedSleeps().sleep) { try await client.session(SessionID("s1")) }
        }
        #expect(server.requests.count == 1)
    }

    @Test func stopsWhenItsTaskIsCancelled() async throws {
        let attempts = Mutex(0)
        let retrying = Task {
            try await untilAnswered {
                attempts.withLock { $0 += 1 }
                throw ServiceError.noAnswer
            }
        }
        try await eventually { attempts.withLock { $0 } == 1 }
        retrying.cancel()
        await #expect(throws: CancellationError.self) { try await retrying.value }
        #expect(attempts.withLock { $0 } == 1)
    }
}

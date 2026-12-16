import Foundation
import Testing

@testable import CloudSWE

/// The one rule for "was this request answered?" and the one backoff, which the outbox and the request cards share.
struct RetryTests {
    @Test(arguments: [
        ServiceError.noAnswer,
        .api(code: .known(.messageUnconfirmed), message: "", status: 503),
        .api(code: .known(.cancelUnconfirmed), message: "", status: 503),
        .api(code: .known(.sandboxCreationUnconfirmed), message: "", status: 503),
        .badAnswer(status: 502),
        .badAnswer(status: 503),
        .badAnswer(status: 504),
        .badAnswer(status: 200),
        .badAnswer(status: 204),
    ])
    func anUnknownOutcomeIsSentAgain(_ error: ServiceError) {
        #expect(error.isUnanswered)
        #expect(OutboxRetryPolicy.classify(error) == .retry)
    }

    @Test(arguments: [
        ServiceError.api(code: .known(.sessionBusy), message: "", status: 409),
        .api(code: .known(.sandboxUnreachable), message: "", status: 503),
        .badAnswer(status: 500),
        .badAnswer(status: 400),
    ])
    func aRealAnswerIsFinal(_ error: ServiceError) {
        #expect(!error.isUnanswered)
        #expect(OutboxRetryPolicy.classify(error) == .final(error))
    }

    @Test func backsOffOneTwoFourEightThenEveryFifteenSeconds() {
        #expect((0..<7).map(retryDelay(afterAttempt:)) == [1, 2, 4, 8, 15, 15, 15].map(Duration.seconds))
    }
}

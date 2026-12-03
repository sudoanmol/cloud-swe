import Foundation

nonisolated extension ServiceError {
    /// The 503 codes that mean "the server can't yet say whether it acted": the same request is sent again, unchanged.
    static let unconfirmedCodes: Set<ApiErrorCode> = [.messageUnconfirmed, .cancelUnconfirmed, .sandboxCreationUnconfirmed]

    /// Whether the call should be sent again, unchanged, because its outcome is unknown.
    var isUnanswered: Bool {
        if self == .noAnswer { return true }
        return code.map(Self.unconfirmedCodes.contains) ?? false
    }
}

/// How long to wait before the next try: 1, 2, 4 and 8 seconds, then every 15 seconds.
nonisolated func retryDelay(afterAttempt attempt: Int) -> Duration {
    attempt < 4 ? .seconds(1 << attempt) : .seconds(15)
}

/// Runs `call` until it gets a real answer: again and again, unchanged, while it fails with `.noAnswer` or an
/// unconfirmed 503, backing off between tries. Any other error, and the task's cancellation, end it at once.
///
/// The call must be the same request every time: build its operation ID and body once, outside the closure.
/// `sleep` is a parameter so tests don't wait.
nonisolated func untilAnswered<Answer: Sendable>(
    sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
    _ call: () async throws -> Answer
) async throws -> Answer {
    var attempt = 0
    while true {
        try Task.checkCancellation()
        do {
            return try await call()
        } catch let error as ServiceError where error.isUnanswered {
            try await sleep(retryDelay(afterAttempt: attempt))
            attempt += 1
        }
    }
}

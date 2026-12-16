import Foundation

nonisolated extension ServiceError {
    /// The 503 codes that mean "the server can't yet say whether it acted": the same request is sent again, unchanged.
    static let unconfirmedCodes: Set<ApiErrorCode> = [.messageUnconfirmed, .cancelUnconfirmed, .sandboxCreationUnconfirmed]

    /// Statuses a gateway in front of the server answers with when the server's own answer never came, so whether it
    /// acted is unknown. The server's own refusals carry an `ApiError` body and are `.api`.
    static let gatewayStatuses: Set<Int> = [502, 503, 504]

    /// Whether the call should be sent again, unchanged, because its outcome is unknown: no answer, an unconfirmed
    /// 503, a gateway's 502, 503 or 504, or a 2xx the app couldn't read. In the last the server took the request and
    /// its receipt is lost: the same ID returns the same receipt, and ending it as a refusal would invite a second
    /// send under a new ID, which runs it twice.
    var isUnanswered: Bool {
        switch self {
        case .noAnswer: true
        case .api: code.map(Self.unconfirmedCodes.contains) ?? false
        case .badAnswer(let status): Self.gatewayStatuses.contains(status) || (200..<300).contains(status)
        case .signedOut: false
        }
    }
}

/// How long to wait after the 0-based failed attempt before the next try: 1, 2, 4 and 8 seconds, then every 15
/// seconds.
nonisolated func retryDelay(afterAttempt attempt: Int) -> Duration {
    attempt < 4 ? .seconds(1 << max(0, attempt)) : .seconds(15)
}

import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct AuthCopyTests {
    @Test func signInFailurePassesServerMessageSkipsCancellationAndHidesUnknownErrors() {
        #expect(AuthCopy.signInFailure(CancellationError()) == nil)

        let refused = ServiceError.api(
            code: Open(ApiErrorCode.invalidRequest),
            message: "Server explanation.",
            status: 400)
        #expect(AuthCopy.signInFailure(refused) == "Server explanation.")

        struct Odd: LocalizedError {
            var errorDescription: String? { "internal-secret-token" }
        }
        let shown = AuthCopy.signInFailure(Odd())
        #expect(shown != nil)
        #expect(shown?.contains("internal-secret-token") == false)
    }

    @Test func aStoredKeyIsOnlyEverAMask() {
        #expect(APIKeyInput.storedMask.allSatisfy { $0 == "•" })
    }
}

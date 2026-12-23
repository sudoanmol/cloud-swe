import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct AuthCopyTests {
    @Test func signInFailurePassesServerMessageSkipsCancellationAndHidesUnknownErrors() {
        #expect(SignInScreen.failureSentence(CancellationError()) == nil)

        let refused = ServiceError.api(
            code: Open(ApiErrorCode.invalidRequest),
            message: "Server explanation.",
            status: 400)
        #expect(SignInScreen.failureSentence(refused) == "Server explanation.")

        struct Odd: LocalizedError {
            var errorDescription: String? { "internal-secret-token" }
        }
        let shown = SignInScreen.failureSentence(Odd())
        #expect(shown != nil)
        #expect(shown?.contains("internal-secret-token") == false)
    }

    @Test func onlyAKeyThePersonDidNotSaveGetsALine() {
        #expect(APIKeyScreen.sourceLine(.client) == nil)
        #expect(APIKeyScreen.sourceLine(.server) != nil)
        #expect(APIKeyScreen.sourceLine(.disabled) != nil)
        #expect(APIKeyScreen.sourceLine(.noKey) == nil)
        #expect(APIKeyScreen.sourceLine(nil) == nil)
    }
}

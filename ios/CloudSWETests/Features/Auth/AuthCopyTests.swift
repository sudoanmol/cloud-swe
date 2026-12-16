import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct AuthCopyTests {
    @Test func closingTheSheetIsNotAFailure() {
        #expect(AuthCopy.signInFailure(CancellationError()) == nil)
    }

    @Test func theServersMessageIsShownAsItIs() {
        let refused = ServiceError.api(
            code: Open(ApiErrorCode.invalidRequest),
            message: "That request wasn't valid. Check it and try again.",
            status: 400)

        #expect(AuthCopy.signInFailure(refused) == "That request wasn't valid. Check it and try again.")
        #expect(AuthCopy.signInFailure(ServiceError.signedOut) == "You're signed out. Sign in again.")
        #expect(AuthCopy.signInFailure(ServiceError.noAnswer) == "No connection. Check your network and try again.")
        #expect(
            AuthCopy.signInFailure(ServiceError.badAnswer(status: 502))
                == "The server sent an answer the app couldn't read. Try again.")
    }

    @Test func anErrorTheAppDoesNotKnowIsNeverShownRaw() {
        struct Odd: Error {}

        #expect(
            AuthCopy.signInFailure(Odd())
                == "The server sent an answer the app couldn't read. Try again.")
    }

    @Test func onlyAKeyThePersonDidNotSaveGetsALine() {
        #expect(AuthCopy.keySource(.client) == nil)
        #expect(AuthCopy.keySource(.worker) != nil)
        #expect(AuthCopy.keySource(.disabled) != nil)
        #expect(AuthCopy.keySource(.noKey) == nil)
        #expect(AuthCopy.keySource(nil) == nil)
    }

    @Test func aPastedKeyIsTrimmed() {
        #expect(APIKeyInput.normalized("  sk-ant-api03-x\n") == "sk-ant-api03-x")
        #expect(APIKeyInput.isUsable("  sk-ant-api03-x\n"))
        #expect(!APIKeyInput.isUsable(" \n "))
    }
}

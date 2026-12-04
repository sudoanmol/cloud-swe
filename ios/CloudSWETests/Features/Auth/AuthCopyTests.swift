import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct AuthCopyTests {
    @Test func closingTheSheetIsNotAFailure() {
        #expect(AuthCopy.signInFailure(CancellationError()) == nil)
    }

    @Test func signInErrorsSayWhatToDo() {
        #expect(AuthCopy.signInFailure(SignInError.sheetFailed) == "Couldn't open GitHub sign-in. Try again.")
        #expect(
            AuthCopy.signInFailure(SignInError.unexpectedRedirect)
                == "GitHub sent back something unexpected. Try again.")
        #expect(AuthCopy.signInFailure(SignInError.notSaved) == "Couldn't save your sign-in on this phone. Try again.")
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

    @Test func theKeySourceIsNamed() {
        #expect(AuthCopy.keySource(.client) == "Saved on your server.")
        #expect(AuthCopy.keySource(.worker) == "The server's own key.")
        #expect(AuthCopy.keySource(.disabled) == "Removed.")
        #expect(AuthCopy.keySource(.noKey) == "No key saved.")
        #expect(AuthCopy.keySource(nil) == nil)
    }

    @Test func aPastedKeyIsTrimmed() {
        #expect(APIKeyInput.normalized("  sk-ant-api03-x\n") == "sk-ant-api03-x")
        #expect(APIKeyInput.isUsable("  sk-ant-api03-x\n"))
        #expect(!APIKeyInput.isUsable(" \n "))
    }

    @Test func aStoredKeyIsOnlyEverAMask() {
        #expect(APIKeyInput.storedMask == "sk-ant-api03-••••••••••")
        #expect(APIKeyInput.storedMask.hasPrefix("sk-ant-api03-"))
        #expect(!APIKeyInput.storedMask.contains("sk-ant-api03-x"))
    }
}

import Foundation

/// The plain sentences Auth shows for a failure, the line naming where the model key comes from, and the rules a typed
/// key follows. Closing the sign-in sheet is not a failure.
nonisolated enum AuthCopy {
    /// Said when the sign-in sheet closes without a code: the person closed it, or GitHub left them on its own page
    /// (after a password, a device check or a passkey) instead of returning to the app.
    /// Said above the sign-in button when the server refused the stored token and the app signed out by itself.
    static let tokenRefused = "You were signed out. Sign in with GitHub again."

    static let sheetClosed = "GitHub didn't send you back. Tap Continue with GitHub again."

    /// Why a sign-in failed, or nil when the person simply closed the sheet.
    static func signInFailure(_ error: any Error) -> String? {
        if error is CancellationError { return nil }

        if let error = error as? SignInError {
            return switch error {
            case .sheetFailed: "Couldn't open GitHub sign-in. Try again."
            case .unexpectedRedirect: "GitHub sent back something unexpected. Try again."
            case .notSaved: "Couldn't save your sign-in on this phone. Try again."
            }
        }

        return serviceFailure(error)
    }

    /// The server's own message when it refused, and a plain one for the three failures that carry none.
    static func serviceFailure(_ error: any Error) -> String {
        switch ServiceError(thrown: error) {
        case .api(_, let message, _): return message
        case .signedOut: return "You're signed out. Sign in again."
        case .noAnswer: return "No connection. Check your network and try again."
        case .badAnswer: return "The server sent an answer the app couldn't read. Try again."
        }
    }

    /// The key states the field can't show by itself: the server's own key is in use, or none is.
    static func keySource(_ source: ModelCredentialSource?) -> String? {
        switch source {
        case .server: "Using the server's key."
        case .disabled: "Your key was removed, so these models won't run until you add one."
        case .client, .noKey, nil: nil
        }
    }
}

nonisolated extension ModelProvider {
    /// Where the provider hands out API keys.
    var keyPage: URL {
        switch self {
        case .anthropic: URL(string: "https://platform.claude.com/settings/keys")!
        case .google: URL(string: "https://aistudio.google.com/apikey")!
        case .openai: URL(string: "https://platform.openai.com/api-keys")!
        }
    }
}

/// What the API key field accepts and what it shows. The key itself is never held after the call that sends it.
nonisolated enum APIKeyInput {
    /// The key without the spaces or line break a paste can bring.
    static func normalized(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func isUsable(_ text: String) -> Bool {
        !normalized(text).isEmpty
    }

    /// What a stored key looks like on screen. The server never returns any part of the key, so this is only dots.
    static let storedMask = "••••••••••••••••"
}

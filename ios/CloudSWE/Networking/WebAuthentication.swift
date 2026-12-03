import AuthenticationServices
import UIKit

/// The system's sign-in sheet, behind one method so tests can answer it.
protocol WebAuthenticating {
    /// Opens `url` in the sheet and returns the URL it redirected to with `callbackScheme`. Throws
    /// `CancellationError` when the person closes the sheet or the task is cancelled.
    func authenticate(at url: URL, callbackScheme: String) async throws -> URL
}

/// `ASWebAuthenticationSession`, sharing Safari's cookies so a GitHub sign-in already there is reused.
final class SystemWebAuthentication: NSObject, WebAuthenticating, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var continuation: CheckedContinuation<URL, any Error>?

    func authenticate(at url: URL, callbackScheme: String) async throws -> URL {
        try Task.checkCancellation()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                // One sheet at a time: a second sign-in closes the first.
                session?.cancel()
                finish(.failure(CancellationError()))
                self.continuation = continuation
                let session = ASWebAuthenticationSession(url: url, callback: .customScheme(callbackScheme)) {
                    @Sendable [weak self] callback, error in
                    let result: Result<URL, any Error> = if let callback {
                        .success(callback)
                    } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                        .failure(CancellationError())
                    } else {
                        .failure(SignInError.sheetFailed)
                    }
                    Task { @MainActor in self?.finish(result) }
                }
                session.prefersEphemeralWebBrowserSession = false
                session.presentationContextProvider = self
                self.session = session
                if !session.start() { finish(.failure(SignInError.sheetFailed)) }
            }
        } onCancel: {
            Task { @MainActor in self.session?.cancel() }
        }
    }

    /// Resumes the waiting caller once; later results for the same sheet are dropped.
    private func finish(_ result: Result<URL, any Error>) {
        continuation?.resume(with: result)
        continuation = nil
        session = nil
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let window = scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? scenes.first?.windows.first {
            return window
        }
        guard let scene = scenes.first else { preconditionFailure("Sign-in needs a window to show its sheet over") }
        return ASPresentationAnchor(windowScene: scene)
    }
}

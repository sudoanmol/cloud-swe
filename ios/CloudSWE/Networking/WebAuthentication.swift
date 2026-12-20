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
    private enum State {
        case idle
        case active(id: UUID, session: ASWebAuthenticationSession, continuation: CheckedContinuation<URL, any Error>)
    }

    private var state: State = .idle

    func authenticate(at url: URL, callbackScheme: String) async throws -> URL {
        try Task.checkCancellation()
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                // One sheet at a time: a second sign-in cancels and finishes the first before replacing state.
                if case .active(let previousID, let previousSession, _) = state {
                    previousSession.cancel()
                    finish(.failure(CancellationError()), id: previousID)
                }
                let session = ASWebAuthenticationSession(url: url, callback: .customScheme(callbackScheme)) {
                    @Sendable [weak self] callback, error in
                    let result: Result<URL, any Error> = if let callback {
                        .success(callback)
                    } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                        .failure(CancellationError())
                    } else {
                        .failure(SignInError.sheetFailed)
                    }
                    Task { @MainActor in self?.finish(result, id: id) }
                }
                session.prefersEphemeralWebBrowserSession = false
                session.presentationContextProvider = self
                state = .active(id: id, session: session, continuation: continuation)
                if !session.start() { finish(.failure(SignInError.sheetFailed), id: id) }
            }
        } onCancel: {
            Task { @MainActor in self.cancel(id: id) }
        }
    }

    /// Cancels only if `id` is still the active sheet, so cancelling an old task never closes a newer sheet.
    private func cancel(id: UUID) {
        guard case .active(let currentID, let session, _) = state, currentID == id else { return }
        session.cancel()
    }

    /// Resumes the waiting caller once; results from superseded or already-finished sheets are dropped.
    private func finish(_ result: Result<URL, any Error>, id: UUID) {
        guard case .active(let currentID, _, let continuation) = state, currentID == id else { return }
        state = .idle
        continuation.resume(with: result)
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

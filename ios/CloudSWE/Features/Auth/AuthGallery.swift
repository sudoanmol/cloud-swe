#if DEBUG
import Observation
import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns: sign-in and the API key, in each of their states and load paths.
    static var auth: [GalleryEntry] {
        AuthGallery.entries
    }
}

private enum AuthGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("sign-in", title: "Sign in") {
                SignInScreen(auth: GalleryAuth())
            },
            GalleryEntry("sign-in", state: "signing-in", title: "Sign in") {
                SignInScreen(auth: GalleryAuth(holdFor: .seconds(600)), startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "failed", title: "Sign in") {
                SignInScreen(auth: GalleryAuth(failure: ServiceError.noAnswer), startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "sheet-closed", title: "Sign in") {
                SignInScreen(auth: GalleryAuth(failure: CancellationError()), startsSigningIn: true)
            },
            GalleryEntry("api-key", state: "none", title: "API key") {
                keyScreen(.noKey)
            },
            GalleryEntry("api-key", state: "added", title: "API key") {
                keyScreen(.client)
            },
            GalleryEntry("api-key", state: "server-key", title: "API key") {
                keyScreen(.server)
            },
            GalleryEntry("api-key", state: "google", title: "API key") {
                APIKeyScreen(provider: .google, store: ModelKeyStore(service: SampleService(SampleState())))
            },
            GalleryEntry("api-key", state: "openai", title: "API key") {
                APIKeyScreen(provider: .openai, store: ModelKeyStore(service: SampleService(SampleState())))
            },
            GalleryEntry("api-key", state: "saving", title: "API key") {
                savingKeyScreen()
            },
            GalleryEntry("api-key", state: "failed", title: "API key") {
                failedKeyScreen()
            },
            GalleryEntry("api-key", state: "loading", title: "API key") {
                loadingKeyScreen()
            },
            GalleryEntry("api-key", state: "load-failed", title: "API key") {
                loadFailedKeyScreen()
            },
        ]
    }

    private static func keyScreen(_ source: ModelCredentialSource) -> some View {
        APIKeyScreen(
            provider: .anthropic, store: ModelKeyStore(service: keyService(source)), isOnboarding: source == .noKey)
    }

    /// A save that never answers, so the button keeps its spinner.
    private static func savingKeyScreen() -> some View {
        let service = keyService(.noKey)
        _ = service.holdNext(.setModelCredential)
        return APIKeyScreen(
            provider: .anthropic, store: ModelKeyStore(service: service), isOnboarding: true,
            draft: "sk-ant-api03-gallery", startsSaving: true)
    }

    /// A save with no connection, which clears the field and shows the server's message.
    private static func failedKeyScreen() -> some View {
        let service = keyService(.noKey)
        service.onEvery(.setModelCredential, .fail(.noAnswer))
        return APIKeyScreen(
            provider: .anthropic, store: ModelKeyStore(service: service), isOnboarding: true,
            draft: "sk-ant-api03-gallery", startsSaving: true)
    }

    private static func keyService(_ source: ModelCredentialSource) -> SampleService {
        var state = SampleState()
        state.modelKeys[.anthropic] = source
        return SampleService(state)
    }

    /// The status is still on its way, so the field shows a spinner.
    private static func loadingKeyScreen() -> some View {
        let service = keyService(.noKey)
        _ = service.holdNext(.modelCredential)
        return APIKeyScreen(provider: .anthropic, store: ModelKeyStore(service: service), isOnboarding: true)
    }

    /// The status couldn't be read, so the field offers Try again.
    private static func loadFailedKeyScreen() -> some View {
        let service = keyService(.noKey)
        service.onEvery(.modelCredential, .fail(.noAnswer))
        return APIKeyScreen(provider: .anthropic, store: ModelKeyStore(service: service), isOnboarding: true)
    }
}

/// Sign-in needs something to call. This one can hold, to show the signing-in state, or fail with a given error.
@Observable
private final class GalleryAuth: Authenticating {
    var isSignedIn = false

    private let holdFor: Duration?
    private let failure: (any Error)?

    init(holdFor: Duration? = nil, failure: (any Error)? = nil) {
        self.holdFor = holdFor
        self.failure = failure
    }

    func signIn() async throws {
        if let holdFor { try await Task.sleep(for: holdFor) }
        if let failure { throw failure }
        isSignedIn = true
    }

    func signOut() {
        isSignedIn = false
    }
}
#endif

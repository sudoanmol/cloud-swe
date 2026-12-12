import Observation
import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns: sign-in and the API key, in each state the board and the load paths show.
    static var auth: [GalleryEntry] {
        #if DEBUG
        AuthGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum AuthGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("sign-in", artboard: "01 Sign in") {
                SignInScreen(auth: GalleryAuth())
            },
            GalleryEntry("sign-in", state: "signing-in", artboard: "01 Sign in") {
                SignInScreen(auth: GalleryAuth(holdFor: .seconds(600)), startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "failed", artboard: "01 Sign in") {
                SignInScreen(auth: GalleryAuth(failure: ServiceError.noAnswer), startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "sheet-closed", artboard: "01 Sign in") {
                SignInScreen(auth: GalleryAuth(failure: CancellationError()), startsSigningIn: true)
            },
            GalleryEntry("api-key", state: "none", artboard: "02 API key") {
                keyScreen(.noKey)
            },
            GalleryEntry("api-key", state: "added", artboard: "02 API key") {
                keyScreen(.client)
            },
            GalleryEntry("api-key", state: "server-key", artboard: "02 API key") {
                keyScreen(.worker)
            },
            GalleryEntry("api-key", state: "saving", artboard: "02 API key") {
                savingKeyScreen()
            },
            GalleryEntry("api-key", state: "failed", artboard: "02 API key") {
                failedKeyScreen()
            },
            GalleryEntry("api-key", state: "loading", artboard: "02 API key") {
                loadingKeyScreen()
            },
            GalleryEntry("api-key", state: "load-failed", artboard: "02 API key") {
                loadFailedKeyScreen()
            },
        ]
    }

    private static func keyScreen(_ source: ModelCredentialSource) -> some View {
        APIKeyScreen(store: ModelKeyStore(service: keyService(source)), isOnboarding: source == .noKey)
    }

    /// A save that never answers, so the button keeps its spinner.
    private static func savingKeyScreen() -> some View {
        let service = keyService(.noKey)
        _ = service.holdNext(.setModelCredential)
        return APIKeyScreen(
            store: ModelKeyStore(service: service), isOnboarding: true, draft: "sk-ant-api03-gallery", startsSaving: true)
    }

    /// A save with no connection, which clears the field and shows the server's message.
    private static func failedKeyScreen() -> some View {
        let service = keyService(.noKey)
        service.onEvery(.setModelCredential, .fail(.noAnswer))
        return APIKeyScreen(
            store: ModelKeyStore(service: service), isOnboarding: true, draft: "sk-ant-api03-gallery", startsSaving: true)
    }

    private static func keyService(_ source: ModelCredentialSource) -> SampleService {
        var state = SampleState()
        state.modelCredential = Sample.credential(source)
        return SampleService(state)
    }

    /// The status is still on its way, so the field shows a spinner.
    private static func loadingKeyScreen() -> some View {
        let service = keyService(.noKey)
        _ = service.holdNext(.modelCredential)
        return APIKeyScreen(store: ModelKeyStore(service: service), isOnboarding: true)
    }

    /// The status couldn't be read, so the field offers Try again.
    private static func loadFailedKeyScreen() -> some View {
        let service = keyService(.noKey)
        service.onEvery(.modelCredential, .fail(.noAnswer))
        return APIKeyScreen(store: ModelKeyStore(service: service), isOnboarding: true)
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

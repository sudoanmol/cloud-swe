import Observation
import SwiftUI

extension GalleryCatalog {
    /// The screens this folder owns: the board's Settings and Environment, plus their loading and failed states.
    static var settings: [GalleryEntry] {
        #if DEBUG
        SettingsGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum SettingsGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("settings", artboard: "06 Settings") {
                settingsScreen(SampleService(.chats), account: SettingsAccount(name: "Anmol Hurkat", login: "sudoanmol"))
            },
            GalleryEntry("settings", state: "loading", artboard: "06 Settings") {
                settingsScreen(loadingService(), account: SettingsAccount(name: "Anmol Hurkat", login: "sudoanmol"))
            },
            GalleryEntry("settings", state: "failed", artboard: "06 Settings") {
                settingsScreen(failingService(), account: SettingsAccount(name: "Anmol Hurkat", login: "sudoanmol"))
            },
            GalleryEntry("environment", artboard: "06b Environment") {
                environmentScreen(SampleService(.chats))
            },
            GalleryEntry("environment", state: "empty", artboard: "06b Environment") {
                environmentScreen(SampleService(emptyState()))
            },
            GalleryEntry("environment", state: "loading", artboard: "06b Environment") {
                environmentScreen(loadingService())
            },
            GalleryEntry("environment", state: "failed", artboard: "06b Environment") {
                environmentScreen(failingService())
            },
        ]
    }

    /// 06's three environments, the saved key and 06b's staging environment.
    private static func settingsScreen(
        _ service: SampleService, account: SettingsAccount? = nil
    ) -> some View {
        SettingsScreen(
            environmentStore: EnvironmentStore(service: service),
            modelKeyStore: ModelKeyStore(service: service),
            auth: SettingsGalleryAuth(),
            account: account
        )
    }

    private static func environmentScreen(_ service: SampleService) -> some View {
        EnvironmentScreen(store: EnvironmentStore(service: service), name: "staging")
    }

    /// Keeps both first reads on their way, so the rows show their loading state.
    private static func loadingService() -> SampleService {
        let service = SampleService(.chats)
        _ = service.holdNext(.environments)
        _ = service.holdNext(.modelCredential)
        return service
    }

    private static func failingService() -> SampleService {
        let service = SampleService(.chats)
        service.onEvery(.environments, .fail(.noAnswer))
        service.onEvery(.modelCredential, .fail(.noAnswer))
        return service
    }

    /// Staging with nothing in it.
    private static func emptyState() -> SampleState {
        var state = SampleState()
        state.environments = [Sample.environment("staging", variables: [:], secrets: [:])]
        return state
    }
}

/// Sign-out needs something to call. The gallery isn't signed in at all.
@Observable
private final class SettingsGalleryAuth: Authenticating {
    var isSignedIn = true

    func signIn() async throws {}

    func signOut() {
        isSignedIn = false
    }
}
#endif

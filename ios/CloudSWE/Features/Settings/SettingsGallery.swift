#if DEBUG
import Observation
import SwiftUI

extension GalleryCatalog {
    /// The screens this folder owns: Settings and Environment, plus their loading and failed states.
    static var settings: [GalleryEntry] {
        SettingsGallery.entries
    }
}

private enum SettingsGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("settings", title: "Settings") {
                settingsScreen(SampleService(.chats))
            },
            GalleryEntry("settings", state: "loading", title: "Settings") {
                settingsScreen(loadingService())
            },
            GalleryEntry("settings", state: "failed", title: "Settings") {
                settingsScreen(failingService())
            },
            GalleryEntry("environment", title: "Environment") {
                environmentScreen(SampleService(.chats))
            },
            GalleryEntry("environment", state: "empty", title: "Environment") {
                environmentScreen(SampleService(emptyState()))
            },
            GalleryEntry("environment", state: "loading", title: "Environment") {
                environmentScreen(loadingService())
            },
            GalleryEntry("environment", state: "failed", title: "Environment") {
                environmentScreen(failingService())
            },
        ]
    }

    /// Settings' three environments, the saved Anthropic key and the staging environment.
    private static func settingsScreen(_ service: SampleService) -> some View {
        SettingsScreen(
            environmentStore: EnvironmentStore(service: service),
            catalogue: ModelCatalogue(service: service),
            modelKeys: ModelKeyStore(service: service),
            accountStore: AccountStore(service: service, fetchAvatar: { _ in Sample.avatarBytes() }),
            auth: SettingsGalleryAuth()
        )
    }

    private static func environmentScreen(_ service: SampleService) -> some View {
        EnvironmentScreen(store: EnvironmentStore(service: service), name: "staging")
    }

    /// Keeps the first reads on their way, so the rows show their loading state.
    private static func loadingService() -> SampleService {
        let service = SampleService(.chats)
        _ = service.holdNext(.environments)
        _ = service.holdNext(.modelCredential)
        _ = service.holdNext(.account)
        return service
    }

    private static func failingService() -> SampleService {
        let service = SampleService(.chats)
        service.onEvery(.environments, .fail(.noAnswer))
        service.onEvery(.modelCredential, .fail(.noAnswer))
        service.onEvery(.account, .fail(.noAnswer))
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

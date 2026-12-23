#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// The screens this folder owns: the API key, Settings and Environment, in each of their states and load paths.
    static var settings: [GalleryEntry] {
        [
            GalleryEntry("api-key", state: "none") {
                keyScreen(keyService(.noKey))
            },
            GalleryEntry("api-key", state: "added") {
                keyScreen(keyService(.client))
            },
            GalleryEntry("api-key", state: "server-key") {
                keyScreen(keyService(.server))
            },
            GalleryEntry("api-key", state: "google") {
                keyScreen(SampleService(SampleState()), provider: .google)
            },
            GalleryEntry("api-key", state: "openai") {
                keyScreen(SampleService(SampleState()), provider: .openai)
            },
            GalleryEntry("api-key", state: "saving") {
                let service = keyService(.noKey)
                _ = service.holdNext(.setModelCredential)
                return keyScreen(service, savesAtOnce: "sk-ant-api03-gallery")
            },
            GalleryEntry("api-key", state: "failed") {
                let service = keyService(.noKey)
                service.onEvery(.setModelCredential, .fail(.noAnswer))
                return keyScreen(service, savesAtOnce: "sk-ant-api03-gallery")
            },
            GalleryEntry("api-key", state: "loading") {
                let service = keyService(.noKey)
                _ = service.holdNext(.modelCredential)
                return keyScreen(service)
            },
            GalleryEntry("api-key", state: "load-failed") {
                let service = keyService(.noKey)
                service.onEvery(.modelCredential, .fail(.noAnswer))
                return keyScreen(service)
            },
            GalleryEntry("settings") {
                settingsScreen(SampleService(.chats))
            },
            GalleryEntry("settings", state: "loading") {
                settingsScreen(loadingService())
            },
            GalleryEntry("settings", state: "failed") {
                settingsScreen(failingService())
            },
            GalleryEntry("environment") {
                environmentScreen(SampleService(.chats))
            },
            GalleryEntry("environment", state: "empty") {
                environmentScreen(SampleService(emptyState()))
            },
            GalleryEntry("environment", state: "loading") {
                environmentScreen(loadingService())
            },
            GalleryEntry("environment", state: "failed") {
                environmentScreen(failingService())
            },
        ]
    }

    private static func keyScreen(
        _ service: SampleService, provider: ModelProvider = .anthropic, savesAtOnce: String? = nil
    ) -> some View {
        APIKeyScreen(provider: provider, store: ModelKeyStore(service: service), savesAtOnce: savesAtOnce)
    }

    private static func keyService(_ source: ModelCredentialSource) -> SampleService {
        var state = SampleState()
        state.modelKeys[.anthropic] = source
        return SampleService(state)
    }

    private static func settingsScreen(_ service: SampleService) -> some View {
        SettingsScreen(app: .sample(service))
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
#endif

#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var newChat: [GalleryEntry] {
        NewChatGallery.entries + StartingChatGallery.entries
    }
}

private enum NewChatGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("new-chat", title: "New chat") {
                NewChatGalleryScreen()
            },
            GalleryEntry("new-chat", state: "empty", title: "New chat") {
                NewChatGalleryScreen(isFilled: false)
            },
            GalleryEntry("new-chat", state: "no-key", title: "New chat without a key") {
                var state = SampleState.chats
                state.modelKeys[.anthropic] = .disabled
                return NewChatGalleryScreen(service: SampleService(state))
            },
            GalleryEntry("new-chat", state: "creating", title: "The chat is being created") {
                let service = SampleService(.chats)
                _ = service.holdNext(.createSession)
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("new-chat", state: "retrying", title: "No answer yet") {
                let service = SampleService(.chats)
                service.onEvery(.createSession, .fail(.noAnswer))
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("new-chat", state: "failed", title: "The server refused the chat") {
                let service = SampleService(.chats)
                service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("model-picker", title: "Model picker") {
                ModelPickerGalleryScreen(service: SampleService(allKeys))
            },
            GalleryEntry("model-picker", state: "one-key", title: "Model picker with one provider's key") {
                ModelPickerGalleryScreen(service: SampleService(SampleState()))
            },
            GalleryEntry("model-picker", state: "gemini", title: "Model picker on a model with fewer efforts") {
                ModelPickerGalleryScreen(service: SampleService(allKeys), choice: Sample.carbon(.medium))
            },
            GalleryEntry("model-picker", state: "failed", title: "The models didn't load") {
                let service = SampleService(allKeys)
                service.onEvery(.models, .fail(.noAnswer))
                return ModelPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", title: "Repo picker") {
                RepoPickerGalleryScreen(service: SampleService(repositories))
            },
            GalleryEntry("repo-picker", state: "empty", title: "Repo picker") {
                var state = SampleState()
                state.repositories = []
                return RepoPickerGalleryScreen(service: SampleService(state), selected: nil)
            },
            GalleryEntry("repo-picker", state: "loading-repositories", title: "Repositories still loading") {
                let service = SampleService(repositories)
                _ = service.holdNext(.repositories)
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "failed-repositories", title: "Repositories didn't load") {
                let service = SampleService(repositories)
                service.onEvery(.repositories, .fail(.refusal(.internalError)))
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "loading", title: "Chats still loading") {
                let service = SampleService(repositories)
                _ = service.holdNext(.sessions)
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "failed", title: "Chats didn't load") {
                let service = SampleService(repositories)
                service.onEvery(.sessions, .fail(.noAnswer))
                return RepoPickerGalleryScreen(service: service)
            },
        ]
    }

    private static var allKeys: SampleState {
        var state = SampleState()
        state.modelKeys = [.anthropic: .client, .google: .client, .openai: .client]
        return state
    }

    /// The repository picker's four recent repositories.
    static var repositories: SampleState {
        var state = SampleState()
        for (title, repo, usedAt) in [
            ("Retry Git proxy pushes on 429", "cloud-swe", Sample.ago(minutes: 1)),
            ("Dark mode for the scoreboard", "bubbles", Sample.ago(hours: 2)),
            ("Tidy the fish config", "dotfiles", Sample.ago(days: 9)),
            ("Fix the socket timeout", "CSE434_Socket_Project", Sample.ago(days: 35)),
        ] {
            state.add(
                Sample.session(
                    title: title, run: .completed("run-recent"),
                    repos: [Sample.repo(url: "https://github.com/sudoanmol/\(repo)")], updatedAt: usedAt))
        }
        return state
    }
}

/// A new chat on a sample account, with real stores and a real outbox. Its defaults are its own, so the screenshot
/// never depends on what was last picked on the Simulator.
@MainActor
private final class NewChatGalleryRig {
    let model: NewChatModel
    let defaults: UserDefaults

    init(service: SampleService) {
        let suite = "new-chat-gallery"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        self.defaults = defaults
        let directory = FileManager.default.temporaryDirectory.appending(path: "new-chat-gallery-\(UUID().uuidString)")
        model = NewChatModel(
            environments: EnvironmentStore(service: service), catalogue: ModelCatalogue(service: service),
            modelKeys: ModelKeyStore(service: service), sessions: SessionListStore(service: service, now: { Sample.now }),
            outbox: Outbox(service: service, directory: directory), drafts: ComposerDrafts(), defaults: defaults)
    }

    /// New chat's choices and first message.
    func fill() {
        model.repo = RepoChoice(pasted: "sudoanmol/cloud-swe")
        model.branch = "main"
        model.environment = "staging"
        model.composer.text = "Pushes fail on GitHub 429s. Add a retry with backoff to the proxy push path and cover it with a test."
    }
}

private struct NewChatGalleryScreen: View {
    @State private var rig: NewChatGalleryRig
    private let isFilled: Bool
    private let sends: Bool

    init(service: SampleService = SampleService(.chats), isFilled: Bool = true, sends: Bool = false) {
        _rig = State(initialValue: NewChatGalleryRig(service: service))
        self.isFilled = isFilled
        self.sends = sends
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) {
                NewChatScreen(model: rig.model)
                    .defaultAppStorage(rig.defaults)
            }
            .task {
                guard isFilled else { return }
                rig.fill()
                if sends { rig.model.composer.send(in: .newChat) }
            }
    }
}

private struct ModelPickerGalleryScreen: View {
    @State private var choice: ModelChoice?
    @State private var catalogue: ModelCatalogue
    @State private var keys: ModelKeyStore

    init(service: SampleService, choice: ModelChoice = Sample.opus(.medium)) {
        _choice = State(initialValue: choice)
        _catalogue = State(initialValue: ModelCatalogue(service: service))
        _keys = State(initialValue: ModelKeyStore(service: service))
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { ModelPickerSheet(choice: $choice, catalogue: catalogue, keys: keys) }
    }
}

private struct RepoPickerGalleryScreen: View {
    @State private var store: SessionListStore
    @State private var repositories: RepositoriesStore
    @State private var selection: RepoChoice?

    init(service: SampleService, selected: String? = "sudoanmol/cloud-swe") {
        _store = State(initialValue: SessionListStore(service: service, now: { Sample.now }))
        _repositories = State(initialValue: RepositoriesStore(service: service, now: { Sample.now }))
        _selection = State(initialValue: selected.flatMap(RepoChoice.init(pasted:)))
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { RepoPickerSheet(sessions: store, repositories: repositories, selection: $selection)
            }
    }
}
#endif

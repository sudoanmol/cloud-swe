import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var newChat: [GalleryEntry] {
        #if DEBUG
        NewChatGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum NewChatGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("new-chat", artboard: "07 New chat") {
                NewChatGalleryScreen()
            },
            GalleryEntry("new-chat", state: "empty", artboard: "07 New chat") {
                NewChatGalleryScreen(isFilled: false)
            },
            GalleryEntry("new-chat", state: "no-key", artboard: "07c New chat without a key") {
                var state = SampleState.chats
                state.modelCredential = Sample.credential(.disabled)
                return NewChatGalleryScreen(service: SampleService(state))
            },
            GalleryEntry("new-chat", state: "creating", artboard: "Not drawn: the chat is being created") {
                let service = SampleService(.chats)
                _ = service.holdNext(.createSession)
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("new-chat", state: "retrying", artboard: "Not drawn: no answer yet") {
                let service = SampleService(.chats)
                service.onEvery(.createSession, .fail(.noAnswer))
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("new-chat", state: "failed", artboard: "Not drawn: the server refused the chat") {
                let service = SampleService(.chats)
                service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
                return NewChatGalleryScreen(service: service, sends: true)
            },
            GalleryEntry("model-picker", artboard: "07b Model picker") {
                ModelPickerGalleryScreen()
            },
            GalleryEntry("repo-picker", artboard: "08 Repo picker") {
                RepoPickerGalleryScreen(service: SampleService(repositories))
            },
            GalleryEntry("repo-picker", state: "empty", artboard: "08 Repo picker") {
                var state = SampleState()
                state.repositories = []
                return RepoPickerGalleryScreen(service: SampleService(state), selected: nil)
            },
            GalleryEntry("repo-picker", state: "loading-repositories", artboard: "Not drawn: repositories still loading") {
                let service = SampleService(repositories)
                _ = service.holdNext(.repositories)
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "failed-repositories", artboard: "Not drawn: repositories didn't load") {
                let service = SampleService(repositories)
                service.onEvery(.repositories, .fail(.refusal(.internalError)))
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "loading", artboard: "Not drawn: chats still loading") {
                let service = SampleService(repositories)
                _ = service.holdNext(.sessions)
                return RepoPickerGalleryScreen(service: service)
            },
            GalleryEntry("repo-picker", state: "failed", artboard: "Not drawn: chats didn't load") {
                let service = SampleService(repositories)
                service.onEvery(.sessions, .fail(.noAnswer))
                return RepoPickerGalleryScreen(service: service)
            },
        ]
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
            environments: EnvironmentStore(service: service), modelKey: ModelKeyStore(service: service),
            sessions: SessionListStore(service: service, now: { Sample.now }),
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
    @State private var choice = ModelChoice(id: .opus, effort: .medium)

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { ModelPickerSheet(choice: $choice) }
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

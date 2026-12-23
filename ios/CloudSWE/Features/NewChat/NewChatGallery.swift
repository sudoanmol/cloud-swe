#if DEBUG
import SwiftUI
import UIKit

extension GalleryCatalog {
    /// The screens this folder owns: New chat, its pickers and the chat it starts, in each of their states.
    static var newChat: [GalleryEntry] {
        [
            GalleryEntry("new-chat") {
                newChatSheet(SampleService(.chats))
            },
            GalleryEntry("new-chat", state: "empty") {
                newChatSheet(SampleService(.chats), opened: { _ in })
            },
            GalleryEntry("new-chat", state: "no-key") {
                var state = SampleState.chats
                state.modelKeys[.anthropic] = .disabled
                return newChatSheet(SampleService(state))
            },
            GalleryEntry("new-chat", state: "creating") {
                let service = SampleService(.chats)
                _ = service.holdNext(.createSession)
                return newChatSheet(service, opened: send)
            },
            GalleryEntry("new-chat", state: "retrying") {
                let service = SampleService(.chats)
                service.onEvery(.createSession, .fail(.noAnswer))
                return newChatSheet(service, opened: send)
            },
            GalleryEntry("new-chat", state: "failed") {
                let service = SampleService(.chats)
                service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
                return newChatSheet(service, opened: send)
            },
            GalleryEntry("model-picker") {
                modelPicker(SampleService(allKeys))
            },
            GalleryEntry("model-picker", state: "one-key") {
                modelPicker(SampleService(SampleState()))
            },
            GalleryEntry("model-picker", state: "gemini") {
                modelPicker(SampleService(allKeys), choice: Sample.carbon(.medium))
            },
            GalleryEntry("model-picker", state: "failed") {
                let service = SampleService(allKeys)
                service.onEvery(.models, .fail(.noAnswer))
                return modelPicker(service)
            },
            GalleryEntry("repo-picker") {
                repoPicker(SampleService(repositories))
            },
            GalleryEntry("repo-picker", state: "empty") {
                var state = SampleState()
                state.repositories = []
                return repoPicker(SampleService(state), selected: nil)
            },
            GalleryEntry("repo-picker", state: "loading-repositories") {
                let service = SampleService(repositories)
                _ = service.holdNext(.repositories)
                return repoPicker(service)
            },
            GalleryEntry("repo-picker", state: "failed-repositories") {
                let service = SampleService(repositories)
                service.onEvery(.repositories, .fail(.refusal(.internalError)))
                return repoPicker(service)
            },
            GalleryEntry("repo-picker", state: "loading") {
                let service = SampleService(repositories)
                _ = service.holdNext(.sessions)
                return repoPicker(service)
            },
            GalleryEntry("repo-picker", state: "failed") {
                let service = SampleService(repositories)
                service.onEvery(.sessions, .fail(.noAnswer))
                return repoPicker(service)
            },
            GalleryEntry("starting-chat") {
                StartingChatScreen(starting: starting(), live: nil, isWaitingForAnswer: false, back: {})
            },
            GalleryEntry("starting-chat", state: "images") {
                StartingChatScreen(starting: starting(images: 2), live: nil, isWaitingForAnswer: false, back: {})
            },
            GalleryEntry("starting-chat", state: "no-answer") {
                StartingChatScreen(starting: starting(), live: nil, isWaitingForAnswer: true, back: {})
            },
            GalleryEntry("starting-chat", state: "titled") {
                StartingChatScreen(
                    starting: starting(), live: Sample.session(title: "Retry Git proxy pushes on 429"),
                    isWaitingForAnswer: false, back: {})
            },
        ]
    }

    private static func newChatSheet(
        _ service: SampleService, opened: @escaping @MainActor (AppModel) -> Void = fill
    ) -> some View {
        GallerySheet(service, opened: opened) { NewChatScreen(model: $0.newChat) }
    }

    private static func modelPicker(_ service: SampleService, choice: ModelChoice = Sample.opus(.medium)) -> some View {
        GallerySheet(service) {
            ModelPickerSheet(choice: .constant(choice), catalogue: $0.catalogue, keys: $0.modelKeys)
        }
    }

    private static func repoPicker(
        _ service: SampleService, selected: RepoChoice? = RepoChoice(pasted: "sudoanmol/cloud-swe")
    ) -> some View {
        GallerySheet(service) {
            RepoPickerSheet(sessions: $0.sessions, repositories: $0.repositories, selection: .constant(selected))
        }
    }

    private static var allKeys: SampleState {
        var state = SampleState()
        state.modelKeys = [.anthropic: .client, .google: .client, .openai: .client]
        return state
    }

    /// The repository picker's four recent repositories.
    private static var repositories: SampleState {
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

    private static func starting(images count: Int = 0) -> StartingChat {
        let bytes = Sample.avatarBytes()
        let images = (0..<count).map { index in
            OutboxImage(id: AttachmentID("starting-\(index)"), model: OutboxImageFile(data: bytes, mediaType: .png))
        }
        return StartingChat(
            id: OperationID("starting-gallery"),
            text: "Pushes fail on GitHub 429s. Add a retry with backoff to the proxy push path and cover it with a test.",
            images: images, thumbnails: Dictionary(uniqueKeysWithValues: images.map { ($0.id, UIImage(data: bytes)!) }),
            folder: "cloud-swe", modelName: "Opus 5.6", modelEffort: "Medium")
    }
}

/// New chat's choices and first message.
private func fill(_ app: AppModel) {
    let newChat = app.newChat
    newChat.repo = RepoChoice(pasted: "sudoanmol/cloud-swe")
    newChat.branch = "main"
    newChat.environment = "staging"
    newChat.composer.text =
        "Pushes fail on GitHub 429s. Add a retry with backoff to the proxy push path and cover it with a test."
}

private func send(_ app: AppModel) {
    fill(app)
    app.newChat.composer.send(in: .newChat)
}

/// A sheet over an empty screen, on a sample account.
private struct GallerySheet<Sheet: View>: View {
    @State private var app: AppModel
    private let opened: @MainActor (AppModel) -> Void
    private let sheet: (AppModel) -> Sheet

    init(
        _ service: SampleService, opened: @escaping @MainActor (AppModel) -> Void = { _ in },
        @ViewBuilder sheet: @escaping (AppModel) -> Sheet
    ) {
        _app = State(initialValue: .sample(service))
        self.opened = opened
        self.sheet = sheet
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { sheet(app) }
            .task { opened(app) }
    }
}
#endif

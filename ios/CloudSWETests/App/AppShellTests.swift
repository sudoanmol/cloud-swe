import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

/// The signed-in app in a window of its own, for what only a screen coming and going does.
@MainActor
private final class ShellRig {
    @Observable final class Scene { var phase = ScenePhase.active }

    private struct Host: View {
        let app: AppModel
        let scene: Scene
        var body: some View { AppShell(app: app).environment(\.scenePhase, scene.phase) }
    }

    let service: SampleService
    let scene = Scene()
    let app: AppModel
    let window: UIWindow
    private let folder = TemporaryFolder()

    init(_ state: SampleState = .chats) throws {
        service = SampleService(state)
        app = AppModel(
            service: service, outboxDirectory: folder.url, fetchAvatar: { _ in Sample.avatarBytes() })
        window = UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene))
        window.rootViewController = UIHostingController(rootView: Host(app: app, scene: scene))
        window.isHidden = false
    }

    isolated deinit { window.isHidden = true }

    /// Opens the sample's finished chat from its row and waits for its stream.
    func openChat() async throws -> (id: SessionID, ref: ConversationRef) {
        let session = SampleState.darkModeChat
        let ref = ConversationRef(session: session.id, conversation: session.activeConversationId)
        try await waitUntil { !self.app.sessions.chats.rows.isEmpty }
        app.navigator.open(.chat(session.id))
        try await waitUntil { self.app.chat(session.id).store?.session != nil }
        return (session.id, ref)
    }

    /// Goes back once the screen has slid in, as a person would.
    func back() async throws {
        try await waitUntil { !self.isMoving(self.window.rootViewController) }
        app.navigator.back()
    }

    private func isMoving(_ controller: UIViewController?) -> Bool {
        guard let controller else { return false }
        return controller.transitionCoordinator != nil || controller.children.contains(where: isMoving)
    }
}

@MainActor
@Suite(.serialized, .timeLimit(.minutes(2)))
struct AppShellTests {
    @Test func aChatStreamsOnlyOnScreenAndInFront() async throws {
        let rig = try ShellRig()
        let ref = try await rig.openChat().ref
        #expect(rig.service.openStreams(to: ref) == 1)
        rig.scene.phase = .background
        try await waitUntil { rig.service.openStreams(to: ref) == 0 }
        rig.scene.phase = .active
        try await waitUntil { rig.service.openStreams(to: ref) == 1 }
        try await rig.back()
        try await waitUntil { rig.service.openStreams(to: ref) == 0 }
    }

    @Test func aChatLeftIsReadAsFarAsItGotAndTheListIsReadAgain() async throws {
        let rig = try ShellRig()
        let (id, ref) = try await rig.openChat()
        // The agent replies while the person watches.
        let answered = Sample.session(
            id: id, title: "Dark mode for the scoreboard", activeConversationId: ref.conversation, updatedAt: .now)
        rig.service.emit(.session(answered), to: ref)
        try await waitUntil { rig.app.chat(id).store?.session == answered }
        try await Task.sleep(for: .seconds(SessionListStore.chatClosedRefreshAfter))
        let reads = rig.service.calls(to: .sessions).count

        try await rig.back()
        try await waitUntil { rig.service.calls(to: .sessions).count == reads + 1 }
        let row = try #require(rig.app.sessions.chats.rows.first { $0.id == id })
        #expect(row.updatedAt == answered.updatedAt)
        #expect(!rig.app.readState.isUnread(row))
    }

    @Test func aReopenedChatStillHasTheOlderMessagesItLoaded() async throws {
        var state = SampleState.stress
        state.pageSize = 50
        let rig = try ShellRig(state)
        let id = try #require(state.sessions.keys.first)
        rig.app.navigator.open(.chat(id))
        try await waitUntil { rig.app.chat(id).store?.session != nil }
        let store = try #require(rig.app.chat(id).store)
        await store.loadOlder()
        try await waitUntil { store.entries.count > 50 && !store.isLoadingOlder }
        try await rig.back()
        try await waitUntil { rig.service.openStreams(to: store.conversation) == 0 }
        let loaded = store.entries.count

        rig.app.navigator.open(.chat(id))
        try await waitUntil { rig.service.openStreams(to: store.conversation) == 1 }
        #expect(try #require(rig.app.chat(id).store).entries.count >= loaded)
    }

    @Test func theChipShowsTheModelTheSessionNames() async throws {
        let rig = try ShellRig()
        let (id, ref) = try await rig.openChat()
        let chat = rig.app.chat(id)
        try await waitUntil { chat.modelName == "Opus 5.6" }
        _ = rig.service.holdNext(.updateSession)
        chat.pick(ModelChoice(provider: .anthropic, id: "claude-haiku-5-5", effort: .high))
        #expect(chat.modelName == "Haiku 5.5")
        // Another phone picked something else.
        rig.service.emit(
            .session(Sample.session(id: id, activeConversationId: ref.conversation, model: Sample.model(Sample.sonnet(.low)))),
            to: ref)
        try await waitUntil { chat.modelName == "Sonnet 5.6" }
    }

    @Test func aRefusalShowsAsAnAlertOverWhateverIsOnScreen() async throws {
        let rig = try ShellRig()
        rig.app.navigator.tab = .settings
        rig.app.navigator.refusal = Refusal(title: "Couldn't archive the chat", message: "Try again in a moment.")
        var alert: UIAlertController? { rig.window.rootViewController?.presentedViewController as? UIAlertController }
        try await waitUntil { alert != nil }
        #expect(alert?.title == "Couldn't archive the chat")
        #expect(alert?.message == "Try again in a moment.")
        #expect(alert?.actions.map(\.title) == ["OK"])
    }

    @Test func aDeepLinkOverAnOpenChatOpensItsOwnChat() async throws {
        let rig = try ShellRig()
        let first = try await rig.openChat().ref
        let linked = SampleState.retryChat
        rig.app.navigator.show(chat: linked.id)
        try await waitUntil { rig.app.chat(linked.id).store?.session != nil }
        try await waitUntil { rig.service.openStreams(to: first) == 0 }
    }

    /// The stream never answers, so only the ten-second limit can bring the chat up.
    @Test func aStartedChatTakesOverAfterTenSecondsWithoutItsStream() async throws {
        let rig = try ShellRig()
        rig.service.onEvery(.events, .hold(SampleGate()))
        try await rig.app.newChat.start(ComposerSubmission(operationId: .random(), text: "Add a retry.", images: []))
        let accepted = ContinuousClock.now
        let starting = try #require(rig.app.newChat.starting)
        let session = try #require(starting.session?.id)
        #expect(rig.app.navigator.path == [.startingChat(starting.id)])
        try await waitUntil { rig.app.navigator.path == [.chat(session)] }
        #expect(ContinuousClock.now - accepted > .seconds(9))
    }
}

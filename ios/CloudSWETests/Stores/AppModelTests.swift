import Foundation
import Testing

@testable import CloudSWE

/// A sign-in that is only a flag, so a test sees which sign-out reached it.
@Observable
private final class FlagAuth: Authenticating {
    private(set) var isSignedIn = true
    func signIn() async throws { isSignedIn = true }
    func signOut() { isSignedIn = false }
}

@Suite(.timeLimit(.minutes(1)))
struct AppModelSignOutTests {
    private func directory() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: "app-model-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("kept".utf8).write(to: folder.appending(path: "item"))
        return folder
    }

    @Test func anExplicitSignOutForgetsTheUnsentMessagesOfTheAccount() throws {
        let folder = try directory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let auth = FlagAuth()
        let app = AppModel(auth: auth, service: SampleService(.chats), outboxDirectory: folder)

        app.auth.signOut()

        #expect(!auth.isSignedIn)
        #expect(!app.auth.isSignedIn)
        #expect(!FileManager.default.fileExists(atPath: folder.path(percentEncoded: false)))
        // The live outbox stops too, so nothing it held goes out under the next sign-in's token.
        #expect(app.outbox.isPaused)
        #expect(app.outbox.pending.isEmpty)
    }

    @Test func aSignOutTheServerCausedKeepsThemForTheNextSignIn() throws {
        let folder = try directory()
        defer { try? FileManager.default.removeItem(at: folder) }
        let auth = FlagAuth()
        let app = AppModel(auth: auth, service: SampleService(.chats), outboxDirectory: folder)

        // What a refused token does: it signs the real sign-in out, not the app's wrapper of it.
        auth.signOut()

        #expect(!app.auth.isSignedIn)
        #expect(FileManager.default.fileExists(atPath: folder.appending(path: "item").path(percentEncoded: false)))
    }
}

@Suite(.timeLimit(.minutes(1)))
struct AppModelInboxTests {
    /// Every push and pop used to make the shell again, and with it an Inbox that took the chat list's archive hook
    /// from the one on screen.
    @Test func archivingStillReachesTheInboxAfterTheShellIsMadeAgain() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "app-model-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let app = AppModel(auth: FlagAuth(), service: SampleService(.chats), outboxDirectory: folder)
        await app.sessions.chats.refresh()
        await app.requests.refresh()
        #expect(app.requests.count == 2)

        _ = AppShell(app: app)
        _ = AppShell(app: app)
        let waiting = try #require(app.sessions.chats.rows.first { $0.needsYou })
        try await app.sessions.archive(waiting.id)

        #expect(app.requests.count == 0)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct AppModelOutboxTests {
    @Test func aMessageRefusedAfterARelaunchComesBackToItsChatsComposer() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "app-model-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let session = SampleState.darkModeChat
        let chat = ConversationRef(session: session.id, conversation: session.activeConversationId)
        let message = SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Fix the header")

        // The last run of the app left the message unsent, as a refused token does.
        var before: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }), directory: folder,
            sleep: { _ in })
        await #expect(throws: ServiceError.signedOut) { try await before?.send(message, to: chat) }
        before = nil

        let refusal = ServiceError.api(
            code: .known(.conversationNotActive), message: "This conversation was rewound.", status: 409)
        let service = SampleService(.chats)
        service.onNext(.submitMessage, .fail(refusal))
        let app = AppModel(auth: FlagAuth(), service: service, outboxDirectory: folder)
        await app.outbox.waitUntilIdle()

        #expect(service.calls(to: .submitMessage).count == 1)
        #expect(app.drafts[.session(session.id)].draft.text == "Fix the header")
        #expect(app.chat(session.id).composer.notice == ComposerModel.message(for: refusal))
        #expect(app.outbox.pending.isEmpty)
    }

    @Test func chatModelOpenFailureDoesNotOverwriteStoreOpenedMeanwhile() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "app-model-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        // Empty state so `service.session(session.id)` throws `.sessionNotFound` once released.
        let service = SampleService(SampleState())
        let session = SampleState.darkModeChat
        let gate = service.holdNext(.session)
        let app = AppModel(auth: FlagAuth(), service: service, outboxDirectory: folder)
        let model = app.chat(session.id)

        let opening = Task { await model.open() }
        await gate.arrived()
        // Meanwhile, creation/handoff opens the store directly, and the in-flight GET then fails.
        model.open(created: session)
        let openedStore = try #require(model.store)
        gate.release()
        await opening.value

        #expect(model.store === openedStore)
        #expect(model.failure == nil)
    }
}

import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct AppModelSignOutTests {
    private let unsent = SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Fix the header")
    private let service = SampleService(.chats)
    private let folder = TemporaryFolder()

    /// A message the last run left unsent, on a server that refuses the token.
    private func leaveUnsent() throws {
        service.onEvery(.submitMessage, .fail(.signedOut))
        let item = OutboxItem(
            id: unsent.operationId, message: unsent, images: [], target: SampleState.darkModeConversation)
        try folder.storage.save(item, images: [])
    }

    @Test func anExplicitSignOutForgetsTheUnsentMessagesOfTheAccount() throws {
        try leaveUnsent()
        var isSignedIn = true
        let app = AppModel(service: service, outboxDirectory: folder.url, endSignIn: { isSignedIn = false })

        app.signOut()

        #expect(!isSignedIn)
        #expect(!FileManager.default.fileExists(atPath: folder.url.path(percentEncoded: false)))
        // The live outbox stops too, so nothing it held goes out under the next sign-in's token.
        #expect(app.outbox.isPaused)
        #expect(app.outbox.pending.isEmpty)
    }

    @Test func aSignOutTheServerCausedKeepsThemForTheNextSignIn() async throws {
        try leaveUnsent()
        var app: AppModel? = AppModel(service: service, outboxDirectory: folder.url)
        await app?.outbox.waitUntilIdle()
        #expect(app?.outbox.isPaused == true)

        // What a refused token does: the sign-in ends by itself, and the app model is dropped without `signOut()`.
        app = nil

        #expect(folder.storage.loadAll().map(\.id) == [unsent.operationId])
    }

    @Test func theNextSignInStartsWithNothingOfTheLast() async {
        let last = AppModel(service: SampleService(.chats), outboxDirectory: folder.url)
        await last.sessions.chats.refresh()
        last.navigator.open(.chat(SampleState.darkModeChat.id))
        last.chat(SampleState.darkModeChat.id).composer.text = "Half a thought"
        last.newChat.composer.text = "Another"
        last.newChat.environment = "staging"

        let next = AppModel(service: SampleService(.chats), outboxDirectory: folder.url)
        #expect(next.sessions.chats.state == .loading)
        #expect(next.navigator.paths.isEmpty)
        #expect(next.chat(SampleState.darkModeChat.id).composer.text.isEmpty)
        #expect(next.newChat.composer.text.isEmpty)
        #expect(next.newChat.environment == nil)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct AppModelRecoveryTests {
    private let service = SampleService(.chats)
    private let folder = TemporaryFolder()

    /// An app whose message got no answer and waits to be sent again.
    private func waitingApp() async throws -> AppModel {
        let app = AppModel(service: service, outboxDirectory: folder.url)
        service.onEvery(.submitMessage, .fail(.noAnswer))
        Task { _ = try? await app.outbox.send(.new(), to: SampleState.darkModeConversation) }
        while app.outbox.pending.first?.isRetrying != true { await Task.yield() }
        service.restore(.submitMessage)
        return app
    }

    @Test func comingBackSendsWhatWaitsAtOnceAndRefreshesTheLists() async throws {
        let app = try await waitingApp()
        await app.becameActive()
        #expect(!app.outbox.isPaused)
        #expect(app.outbox.pending.allSatisfy { !$0.isRetrying })
        #expect(!app.sessions.chats.rows.isEmpty)
        await app.outbox.waitUntilIdle()
        #expect(app.outbox.pending.isEmpty)
    }

    @Test func aConnectionThatReturnsSendsWhatWaitsAndLoadsWhatFailedAgain() async throws {
        let app = try await waitingApp()
        let reads: [SampleRoute] = [.sessions, .environments, .models, .modelCredential, .account]
        for route in reads { service.onEvery(route, .fail(.noAnswer)) }
        await app.sessions.chats.refresh()
        await app.environments.environments.refresh()
        await app.catalogue.answer.refresh()
        await app.modelKeys.refresh()
        await app.account.refresh()
        let failures = {
            [
                app.sessions.chats.error, app.environments.environments.error, app.catalogue.answer.error,
                app.modelKeys.error, app.account.github.error,
            ]
        }
        #expect(failures().allSatisfy { $0 == .noAnswer })

        for route in reads { service.restore(route) }
        await app.connectionRestored()
        #expect(!app.outbox.isPaused)
        #expect(app.outbox.pending.allSatisfy { !$0.isRetrying })
        #expect(failures().allSatisfy { $0 == nil })
        await app.outbox.waitUntilIdle()
        #expect(app.outbox.pending.isEmpty)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct AppModelInboxTests {
    private let folder = TemporaryFolder()

    /// Every push and pop used to make the shell again, and with it an Inbox that took the chat list's archive hook
    /// from the one on screen.
    @Test func archivingStillReachesTheInboxAfterTheShellIsMadeAgain() async throws {
        let app = AppModel(service: SampleService(.chats), outboxDirectory: folder.url)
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
    private let folder = TemporaryFolder()

    @Test func aMessageRefusedAfterARelaunchComesBackToItsChatsComposer() async throws {
        let session = SampleState.darkModeChat
        // The last run of the app left the message unsent, as a refused token does.
        await folder.launchSignedOut(sending: .new("Fix the header"), to: SampleState.darkModeConversation)

        let refusal = ServiceError.api(
            code: .known(.conversationNotActive), message: "This conversation was rewound.", status: 409)
        let service = SampleService(.chats)
        service.onNext(.submitMessage, .fail(refusal))
        let app = AppModel(service: service, outboxDirectory: folder.url)
        await app.outbox.waitUntilIdle()

        #expect(service.calls(to: .submitMessage).count == 1)
        #expect(app.drafts[.session(session.id)].draft.text == "Fix the header")
        #expect(app.chat(session.id).composer.notice == ComposerModel.message(for: refusal))
        #expect(app.outbox.pending.isEmpty)
    }
}

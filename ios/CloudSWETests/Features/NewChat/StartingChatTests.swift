import Foundation
import Testing

@testable import CloudSWE

/// Send in New chat: the chat shows at once while it starts, and the chat takes its place once it exists.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct StartingChatTests {
    private let draft = "Pushes fail on GitHub 429s. Add a retry."

    /// Fills New chat with the choices and the draft, opens it as a sheet over the chat list, and presses Send.
    private func send(_ rig: NewChatRig, images: [ComposerImage] = []) {
        rig.choose()
        rig.navigator.open(.newChat)
        rig.model.composer.draft.images = images
        rig.typeAndSend(draft)
    }

    @Test func sendShowsTheStartingChatBeforeAnyAnswer() async throws {
        let rig = try NewChatRig()
        rig.navigator.tab = .inbox
        let gate = rig.service.holdNext(.createSession)
        send(rig)
        await gate.arrived()

        let starting = try #require(rig.model.starting)
        #expect(rig.navigator.sheets.isEmpty)
        #expect(rig.navigator.tab == .chats)
        #expect(rig.navigator.path == [.startingChat(starting.id)])
        #expect(starting.id == rig.created.first?.operationId)
        #expect(starting.text == draft)
        #expect(starting.folder == "cloud-swe")
        #expect(starting.rows.last?.content == .status(.thinking))
        #expect(starting.session == nil)
        #expect(!starting.isAccepted)

        gate.release()
        try await waitUntil { rig.accepted != nil }
        // Nothing moves by itself when the chat is accepted: the starting screen hands over once the chat's store
        // is ready.
        #expect(rig.navigator.path == [.startingChat(starting.id)])
    }

    @Test func anAcceptedChatTakesTheStartingScreensPlace() async throws {
        let rig = try NewChatRig()
        send(rig)
        try await waitUntil { rig.accepted != nil }
        let starting = try #require(rig.model.starting)
        let session = try #require(rig.accepted)
        // Another tab held the chat already, as a notification can open it: it leaves that stack.
        rig.navigator.paths[.inbox] = [.chat(session), .changes(session)]

        #expect(rig.navigator.handOver(starting: starting.id, to: session))
        #expect(rig.navigator.tab == .chats)
        #expect(rig.navigator.path == [.chat(session)])
        #expect(rig.navigator.paths[.inbox] == [])
    }

    @Test func theChatTakesOverOnlyOnceItsStoreHasEntriesOrStops() throws {
        let empty = ConversationStore(snapshot: try ConversationSamples.snapshot(entries: []))
        #expect(!StartingChat.canHandOver(to: empty))
        let filled = ConversationStore(snapshot: try ConversationSamples.snapshot())
        #expect(StartingChat.canHandOver(to: filled))
        // A refusal or sign-out is the chat screen's to explain, so it takes over then too.
        let refused = ConversationStore(
            snapshot: try ConversationSamples.snapshot(entries: []), connection: .refused("Gone"))
        #expect(StartingChat.canHandOver(to: refused))
        let signedOut = ConversationStore(
            snapshot: try ConversationSamples.snapshot(entries: []), connection: .signedOut)
        #expect(StartingChat.canHandOver(to: signedOut))
        let unopened = ConversationStore(
            feed: SampleService(), conversation: ConversationRef(session: SessionID("s"), conversation: "1"))
        #expect(!StartingChat.canHandOver(to: unopened))
    }

    @Test func aFinalRefusalReopensNewChatWithTheDraftAndTheReason() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
        let image = ComposerImage(
            id: AttachmentID("image-1"),
            state: .ready(OutboxImage(id: AttachmentID("image-1"), model: OutboxImageFile(data: Data([1]), mediaType: .png))),
            thumbnail: nil)
        send(rig, images: [image])
        try await waitUntil { rig.model.composer.notice != nil }

        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.sheets == [.newChat])
        #expect(rig.model.composer.text == draft)
        #expect(rig.model.composer.images.map(\.id) == [image.id])
        #expect(rig.model.composer.trailingAction(in: .newChat) == .sendEnabled)
        #expect(rig.model.starting == nil)
        #expect(rig.model.environment == "staging")
    }

    @Test func aRefusalAfterThePersonLeftPutsTheDraftBackWithoutOpeningAnything() async throws {
        // The first try gets no answer, and the person leaves while the outbox waits to try again; the second try is
        // refused.
        let backoff = SampleGate()
        let rig = try NewChatRig(sleep: { _ in try await backoff.pass() })
        rig.service.onNext(.createSession, .fail(.noAnswer))
        rig.service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
        send(rig)
        try await waitUntil { rig.model.isWaitingForAnswer }
        rig.navigator.back()
        #expect(rig.navigator.path.isEmpty)
        backoff.release()

        try await waitUntil { rig.model.composer.notice != nil }
        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.sheets.isEmpty)
        #expect(rig.model.composer.text == draft)
        #expect(rig.model.starting == nil)
    }

    @Test func noAnswerSaysSoThenSucceedsWithTheSameOperationID() async throws {
        let backoff = SampleGate()
        let rig = try NewChatRig(sleep: { _ in try await backoff.pass() })
        rig.service.onNext(.createSession, .fail(.noAnswer))
        send(rig)
        try await waitUntil { rig.model.isWaitingForAnswer }
        let starting = try #require(rig.model.starting)
        #expect(rig.navigator.path == [.startingChat(starting.id)])
        #expect(rig.model.composer.notice == nil)

        backoff.release()
        try await waitUntil { rig.accepted != nil }
        #expect(!rig.model.isWaitingForAnswer)
        #expect(rig.created.count == 2)
        #expect(Set(rig.created.map(\.operationId)) == [starting.id])
        #expect(rig.sent.count == 1)
    }

    @Test func goingBackWhileItStartsDoesNotOpenTheChatAgain() async throws {
        let rig = try NewChatRig()
        let gate = rig.service.holdNext(.createSession)
        send(rig)
        await gate.arrived()
        let starting = try #require(rig.model.starting)
        rig.navigator.back()
        gate.release()

        try await waitUntil { rig.accepted != nil }
        let session = try #require(rig.accepted)
        #expect(rig.navigator.path.isEmpty)
        #expect(!rig.navigator.handOver(starting: starting.id, to: session))
        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.sheets.isEmpty)
        // The chat exists, with its message: the list shows it when it refreshes.
        #expect(rig.sent.first?.conversation.session == session)
    }
}

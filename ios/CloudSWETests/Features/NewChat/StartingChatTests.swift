import Foundation
import Testing

@testable import CloudSWE

/// Waits up to five seconds for `condition`, checking every 10 ms.
@MainActor
private func waitFor(_ condition: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The condition never held", sourceLocation: sourceLocation)
    throw CancellationError()
}

/// Send in New chat: the chat shows at once while it starts, and the chat takes its place once it exists.
@MainActor
@Suite(.timeLimit(.minutes(1)))
struct StartingChatTests {
    private let draft = "Pushes fail on GitHub 429s. Add a retry."

    /// Fills New chat with the choices and the draft, opens it as a sheet over the chat list, and presses Send.
    private func send(_ rig: NewChatRig, images: [ComposerImage] = []) {
        rig.choose()
        rig.navigator.present(.newChat)
        rig.model.composer.text = draft
        rig.model.composer.draft.images = images
        rig.model.composer.send(in: .newChat)
    }

    @Test func sendShowsTheStartingChatBeforeAnyAnswer() async throws {
        let rig = try NewChatRig()
        rig.navigator.tab = .inbox
        let gate = rig.service.holdNext(.createSession)
        send(rig)
        await gate.arrived()

        let starting = try #require(rig.model.starting)
        #expect(rig.navigator.presented.isEmpty)
        #expect(rig.navigator.tab == .chats)
        #expect(rig.navigator.path == [.startingChat(starting.id)])
        #expect(starting.id == rig.created.first?.operationId)
        #expect(starting.text == draft)
        #expect(starting.folder == "cloud-swe")
        #expect(starting.statusLine == "Starting · cloud-swe")
        #expect(starting.title(live: nil) == "New chat")
        #expect(starting.session == nil)
        #expect(!starting.isAccepted)

        gate.release()
        try await waitFor { rig.accepted != nil }
        // Nothing moves by itself when the chat is accepted: the starting screen hands over once the chat's store
        // is ready.
        #expect(rig.navigator.path == [.startingChat(starting.id)])
    }

    @Test func anAcceptedChatTakesTheStartingScreensPlace() async throws {
        let rig = try NewChatRig()
        send(rig)
        try await waitFor { rig.accepted != nil }
        let starting = try #require(rig.model.starting)
        let session = try #require(rig.accepted)
        #expect(starting.title(live: nil) == "New chat")
        // Another tab held the chat already, as a notification can open it: it leaves that stack.
        rig.navigator.paths[.inbox] = [.chat(session), .changes(session)]

        #expect(rig.navigator.handOver(starting: starting.id, to: session))
        #expect(rig.navigator.tab == .chats)
        #expect(rig.navigator.path == [.chat(session)])
        #expect(rig.navigator.paths[.inbox] == [])
    }

    @Test func theTitleShowsAsSoonAsTheServerHasOne() throws {
        let starting = StartingChat(
            id: OperationID("start"), text: draft, images: [], thumbnails: [:], folder: nil,
            model: ModelChoice(id: .opus, effort: .medium))
        #expect(starting.title(live: nil) == "New chat")
        #expect(starting.statusLine == "Starting")
        let titled = try ConversationSamples.session(title: "Retry pushes on 429")
        #expect(starting.title(live: titled) == "Retry pushes on 429")
    }

    @Test func theChatTakesOverOnlyOnceItsStoreHasEntries() throws {
        let empty = ConversationStore(snapshot: try ConversationSamples.snapshot(entries: []))
        #expect(!StartingChat.canHandOver(to: empty))
        let filled = ConversationStore(snapshot: try ConversationSamples.snapshot())
        #expect(StartingChat.canHandOver(to: filled))
        // A refusal is the chat screen's to explain, so it takes over then too.
        let refused = ConversationStore(snapshot: try ConversationSamples.snapshot(entries: []), connection: .refused("Gone"))
        #expect(StartingChat.canHandOver(to: refused))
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
        try await waitFor { rig.model.composer.notice != nil }

        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.presented == [.sheet(.newChat)])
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
        try await waitFor { rig.model.isWaitingForAnswer }
        rig.navigator.back()
        #expect(rig.navigator.path.isEmpty)
        backoff.release()

        try await waitFor { rig.model.composer.notice != nil }
        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.presented.isEmpty)
        #expect(rig.model.composer.text == draft)
        #expect(rig.model.starting == nil)
    }

    @Test func noAnswerSaysSoThenSucceedsWithTheSameOperationID() async throws {
        let backoff = SampleGate()
        let rig = try NewChatRig(sleep: { _ in try await backoff.pass() })
        rig.service.onNext(.createSession, .fail(.noAnswer))
        send(rig)
        try await waitFor { rig.model.isWaitingForAnswer }
        let starting = try #require(rig.model.starting)
        #expect(rig.navigator.path == [.startingChat(starting.id)])
        #expect(rig.model.composer.notice == nil)

        backoff.release()
        try await waitFor { rig.accepted != nil }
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

        try await waitFor { rig.accepted != nil }
        let session = try #require(rig.accepted)
        #expect(rig.navigator.path.isEmpty)
        #expect(!rig.navigator.handOver(starting: starting.id, to: session))
        #expect(rig.navigator.path.isEmpty)
        #expect(rig.navigator.presented.isEmpty)
        // The chat exists, with its message: the list shows it when it refreshes.
        #expect(rig.sent.first?.conversation.session == session)
    }
}

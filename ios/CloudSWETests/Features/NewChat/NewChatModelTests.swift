import Foundation
import Testing

@testable import CloudSWE

/// A new chat on a sample account, with real stores, a real outbox and defaults of its own.
@MainActor
final class NewChatRig {
    let service: SampleService
    let outbox: Outbox
    let drafts = ComposerDrafts()
    let defaults: UserDefaults
    let model: NewChatModel
    let navigator = Navigator()
    private let suite = "new-chat-tests-\(UUID().uuidString)"
    private let folder = TemporaryFolder()

    init(_ state: SampleState = .chats, sleep: @escaping Outbox.Sleep = { _ in }) throws {
        service = SampleService(state)
        outbox = Outbox(service: service, directory: folder.url, sleep: sleep)
        defaults = try #require(UserDefaults(suiteName: suite))
        model = NewChatModel(
            environments: EnvironmentStore(service: service), catalogue: ModelCatalogue(service: service),
            modelKeys: ModelKeyStore(service: service), outbox: outbox, drafts: drafts, navigator: navigator,
            defaults: defaults)
    }

    isolated deinit {
        defaults.removePersistentDomain(forName: suite)
    }

    /// The chat the last start made, once its first message was accepted.
    var accepted: SessionID? {
        model.starting.flatMap { $0.isAccepted ? $0.session?.id : nil }
    }

    func choose() {
        model.repo = RepoChoice(pasted: "sudoanmol/cloud-swe")
        model.branch = "main"
        model.environment = "staging"
    }

    /// Types a message and presses Send.
    func typeAndSend(_ text: String = "Add a retry.") {
        model.composer.text = text
        model.composer.send(in: .newChat)
    }

    func send(_ text: String = "Add a retry.") async throws {
        try await model.start(ComposerSubmission(operationId: .random(), text: text, images: []))
    }

    var created: [CreateSessionRequest] {
        service.calls(to: .createSession).compactMap {
            if case .createSession(let request) = $0 { request } else { nil }
        }
    }

    var sent: [(request: SubmitMessageRequest, conversation: ConversationRef)] {
        service.calls(to: .submitMessage).compactMap {
            if case .submitMessage(let request, let conversation) = $0 { (request, conversation) } else { nil }
        }
    }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct NewChatModelTests {
    @Test func createsTheChatThenSendsItsFirstMessage() async throws {
        let rig = try NewChatRig()
        rig.choose()
        try await rig.send("Add a retry.")

        let request = try #require(rig.created.first)
        #expect(rig.created.count == 1)
        #expect(request.environment == "staging")
        #expect(request.repo == InitialRepo(url: "https://github.com/sudoanmol/cloud-swe", branch: "main"))
        // The model and effort on screen are sent even when they are the defaults.
        #expect(request.model == Sample.opus(.high))

        let message = try #require(rig.sent.first)
        #expect(message.request.text == "Add a retry.")
        #expect(message.request.mode == .reject)
        let session = try await rig.service.session(message.conversation.session)
        #expect(message.conversation.conversation == session.activeConversationId)
        #expect(rig.accepted == session.id)
        #expect(rig.model.repo == nil)
        #expect(rig.model.environment == nil)
        #expect(rig.model.inFlight == nil)
    }

    @Test func theFirstMessageStaysInTheBoxUntilTheChatTakesIt() async throws {
        let rig = try NewChatRig()
        let gate = rig.service.holdNext(.createSession)
        rig.typeAndSend()
        await gate.arrived()
        #expect(rig.model.composer.isSubmitting)
        #expect(rig.model.composer.trailingAction(in: .newChat) == .sending)
        #expect(rig.model.composer.text == "Add a retry.")

        // A second send while the first is on its way does nothing.
        rig.model.composer.send(in: .newChat)
        rig.model.composer.tapTrailing(in: .newChat)

        gate.release()
        try await waitUntil { !rig.model.composer.isSubmitting }
        #expect(rig.model.composer.text.isEmpty)
        #expect(rig.model.composer.notice == nil)
        #expect(rig.model.composer.trailingAction(in: .newChat) == .sendDisabled)
        #expect(rig.created.count == 1)
        #expect(rig.sent.count == 1)
        #expect(rig.accepted != nil)
    }

    @Test func startsWithTheStoredModel() async throws {
        let rig = try NewChatRig()
        rig.defaults.set("claude-sonnet-5-6", forKey: "defaultModel")
        rig.defaults.set(ThinkingEffort.xhigh.rawValue, forKey: "defaultEffort")
        try await rig.send()
        #expect(rig.created.first?.model == Sample.sonnet(.xhigh))
        #expect(rig.created.first?.repo == nil)
        #expect(rig.created.first?.environment == nil)
    }

    @Test func aStoredModelThatIsNoLongerListedStillStartsTheChat() async throws {
        let rig = try NewChatRig()
        rig.defaults.set("claude-sonnet-5-5", forKey: "defaultModel")
        rig.defaults.set(ThinkingEffort.low.rawValue, forKey: "defaultEffort")
        await rig.model.catalogue.answer.refresh()
        try await rig.send()
        let stored = ModelChoice(provider: .anthropic, id: "claude-sonnet-5-5", effort: .low)
        #expect(rig.created.first?.model == stored)
    }

    @Test func withoutAKnownStoredModelStartsOnOpusAtHigh() throws {
        let rig = try NewChatRig()
        let stored = DefaultModelChoice(store: rig.defaults)
        #expect(stored.wrappedValue == Sample.opus(.high))
        rig.defaults.set("mistral", forKey: "defaultProvider")
        rig.defaults.set("large", forKey: "defaultModel")
        rig.defaults.set("extreme", forKey: "defaultEffort")
        #expect(stored.wrappedValue == Sample.opus(.high))
    }

    @Test func anotherRepositoryStartsAtItsDefaultBranch() throws {
        let rig = try NewChatRig()
        rig.choose()
        rig.model.repo = RepoChoice(pasted: "SudoAnmol/cloud-swe")
        #expect(rig.model.branch == "main")
        rig.model.repo = RepoChoice(pasted: "sudoanmol/bubbles")
        #expect(rig.model.branch == nil)
    }

    /// The sample account has an Anthropic key only.
    @Test func withoutAKeyForItsProviderNothingIsCreatedAndTheDraftStays() async throws {
        let rig = try NewChatRig()
        rig.defaults.set("google", forKey: "defaultProvider")
        rig.defaults.set("gemini-4-carbon", forKey: "defaultModel")
        await rig.model.modelKeys.refresh()
        await rig.model.catalogue.answer.refresh()
        rig.typeAndSend()
        try await waitUntil { rig.model.composer.notice != nil }
        #expect(rig.model.composer.notice == "Add your Google API key to start a chat.")
        #expect(rig.model.composer.text == "Add a retry.")
        #expect(rig.created.isEmpty)
    }

    @Test func aRefusedChatKeepsTheDraftAndTheChoices() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.createSession, .fail(.refusal(.unknownEnvironment)))
        rig.choose()
        rig.typeAndSend()
        try await waitUntil { rig.model.composer.notice != nil }
        #expect(rig.model.composer.text == "Add a retry.")
        #expect(rig.model.composer.trailingAction(in: .newChat) == .sendEnabled)
        #expect(rig.model.environment == "staging")
        #expect(rig.accepted == nil)

        rig.model.composer.send(in: .newChat)
        try await waitUntil { rig.accepted != nil }
        // A refusal is the server's answer, so the next try is a new action.
        #expect(Set(rig.created.map(\.operationId)).count == 2)
    }

    @Test func aRefusedFirstMessageReusesItsSession() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
        rig.choose()
        await #expect(throws: ServiceError.self) { try await rig.send() }
        #expect(rig.accepted == nil)

        try await rig.send()
        #expect(rig.created.count == 1)
        #expect(Set(rig.sent.map(\.conversation)).count == 1)
        #expect(rig.accepted != nil)
    }

    @Test func changedChoicesAfterARefusedMessageMakeANewSession() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
        rig.choose()
        await #expect(throws: ServiceError.self) { try await rig.send() }

        rig.model.environment = "production"
        try await rig.send()
        #expect(rig.created.map(\.environment) == ["staging", "production"])
        #expect(Set(rig.sent.map(\.conversation)).count == 2)
    }

    @Test func aSessionThatIsGoneIsNotReused() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.submitMessage, .fail(.refusal(.sessionNotFound)))
        await #expect(throws: ServiceError.self) { try await rig.send() }
        try await rig.send()
        #expect(rig.created.count == 2)
    }

    @Test func aSignOutWhileCreatingLeavesTheChatAndItsMessageToTheOutbox() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.createSession, .fail(.signedOut))
        rig.choose()
        rig.typeAndSend()
        // The outbox holds the chat and its message as one item, so the box empties.
        try await waitUntil { rig.model.composer.text.isEmpty }
        #expect(rig.model.composer.notice == nil)
        #expect(rig.outbox.pending.count == 1)

        rig.outbox.resume()
        await rig.outbox.waitUntilIdle()
        #expect(rig.outbox.pending.isEmpty)
        #expect(rig.created.count == 2)
        #expect(Set(rig.created).count == 1)
        #expect(rig.sent.count == 1)
        #expect(rig.sent.first?.request.text == "Add a retry.")
    }

    @Test func aSignOutWhileSendingLeavesTheMessageToTheOutbox() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.submitMessage, .fail(.signedOut))
        rig.choose()
        rig.typeAndSend()
        try await waitUntil { rig.model.composer.text.isEmpty }
        #expect(rig.model.composer.notice == nil)
        #expect(rig.model.repo == nil)
        #expect(rig.outbox.pending.count == 1)

        rig.outbox.resume()
        await rig.outbox.waitUntilIdle()
        #expect(rig.sent.count == 2)
        #expect(Set(rig.sent.map(\.request)).count == 1)
        #expect(rig.created.count == 1)
    }

    @Test func saysWhenTheServerHasNotAnswered() async throws {
        // The outbox's wait between tries never ends here, so the retrying state holds still.
        let rig = try NewChatRig(sleep: { _ in try await Task.sleep(for: .seconds(3_600)) })
        rig.service.onEvery(.createSession, .fail(.noAnswer))
        #expect(!rig.model.isWaitingForAnswer)
        let sending = Task { try await rig.send("Add a retry.") }
        try await waitUntil { rig.model.isWaitingForAnswer }
        #expect(rig.model.inFlight == rig.created.first?.operationId)

        // A second message while one is on its way makes no second chat.
        await #expect(throws: CancellationError.self) { try await rig.send("Again.") }
        #expect(rig.created.count == 1)

        sending.cancel()
        await #expect(throws: CancellationError.self) { try await sending.value }
        #expect(rig.model.inFlight == nil)
    }
}

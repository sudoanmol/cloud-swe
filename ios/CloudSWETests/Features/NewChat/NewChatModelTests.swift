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

    init(_ state: SampleState = .chats, sleep: @escaping Outbox.Sleep = { _ in }) throws {
        service = SampleService(state)
        let directory = FileManager.default.temporaryDirectory.appending(path: suite)
        outbox = Outbox(service: service, directory: directory, sleep: sleep)
        defaults = try #require(UserDefaults(suiteName: suite))
        model = NewChatModel(
            environments: EnvironmentStore(service: service), catalogue: ModelCatalogue(service: service),
            modelKeys: ModelKeyStore(service: service), sessions: SessionListStore(service: service, now: { Sample.now }), outbox: outbox, drafts: drafts,
            defaults: defaults)
        navigator.follow(model)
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

/// Waits up to five seconds for `condition`, checking every 10 ms.
@MainActor
private func waitUntil(_ condition: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The condition never held", sourceLocation: sourceLocation)
    throw CancellationError()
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
        rig.model.composer.text = "Add a retry."
        rig.model.composer.send(in: .newChat)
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
        rig.defaults.set("claude-sonnet-5-6", forKey: SettingsDefaults.modelKey)
        rig.defaults.set(ThinkingEffort.xhigh.rawValue, forKey: SettingsDefaults.effortKey)
        try await rig.send()
        #expect(rig.created.first?.model == Sample.sonnet(.xhigh))
        #expect(rig.created.first?.repo == nil)
        #expect(rig.created.first?.environment == nil)
    }

    @Test func aStoredModelTheServerDroppedStartsOnTheProvidersFirstAtTheSameEffort() async throws {
        let rig = try NewChatRig()
        rig.defaults.set("claude-sonnet-5-5", forKey: SettingsDefaults.modelKey)
        rig.defaults.set(ThinkingEffort.low.rawValue, forKey: SettingsDefaults.effortKey)
        await rig.model.catalogue.refresh()
        try await rig.send()
        #expect(rig.created.first?.model == Sample.opus(.low))
    }

    @Test func withoutAKnownStoredModelStartsOnOpusAtHigh() throws {
        let start = Sample.opus(.high)
        #expect(try ModelChoice(defaults: NewChatRig().defaults) == start)
        #expect(ModelChoice(storedProvider: "mistral", storedModel: "large", storedEffort: "extreme") == start)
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
        rig.defaults.set("google", forKey: SettingsDefaults.providerKey)
        rig.defaults.set("gemini-4-carbon", forKey: SettingsDefaults.modelKey)
        await rig.model.modelKeys.refresh()
        rig.model.composer.text = "Add a retry."
        rig.model.composer.send(in: .newChat)
        try await waitUntil { rig.model.composer.notice != nil }
        #expect(rig.model.composer.notice == "Add your Google API key to start a chat.")
        #expect(rig.model.composer.text == "Add a retry.")
        #expect(rig.created.isEmpty)
    }

    @Test func aRefusedChatKeepsTheDraftAndTheChoices() async throws {
        let rig = try NewChatRig()
        rig.service.onNext(.createSession, .fail(.refusal(.sandboxLimitReached)))
        rig.choose()
        rig.model.composer.text = "Add a retry."
        rig.model.composer.send(in: .newChat)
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
        rig.model.composer.text = "Add a retry."
        rig.model.composer.send(in: .newChat)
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
        rig.model.composer.text = "Add a retry."
        rig.model.composer.send(in: .newChat)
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

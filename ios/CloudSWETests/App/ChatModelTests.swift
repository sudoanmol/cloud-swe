import Foundation
import Testing

@testable import CloudSWE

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

@Suite(.timeLimit(.minutes(1)))
struct ChatModelTests {
    /// The composer's chip opens the picker before the chat's session has arrived. A pick then would be made without
    /// knowing the chat's model, and could move it to another one.
    @Test func aPickWaitsUntilTheChatsModelIsKnown() async throws {
        let service = SampleService(.chats)
        let catalogue = ModelCatalogue(service: service)
        await catalogue.refresh()
        let directory = FileManager.default.temporaryDirectory.appending(path: "chat-model-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let session = try #require(service.state.sessions.values.first)
        let chat = ChatModel(
            id: session.id, service: service, catalogue: catalogue, sessions: SessionListStore(service: service),
            outbox: Outbox(service: service, directory: directory), drafts: ComposerDrafts())
        await chat.open()
        #expect(chat.modelChoice == nil)
        chat.pick(Sample.carbon(.high))
        #expect(chat.modelChoice == nil)

        chat.store?.start()
        try await waitUntil { chat.store?.session != nil }
        chat.store?.stop()
        #expect(chat.modelName == "Opus 5.6")
        chat.pick(Sample.carbon(.high))
        #expect(chat.modelName == "Gemini 4 Carbon")
        try await waitUntil { !service.calls(to: .updateSession).isEmpty }
        #expect(service.calls(to: .updateSession).count == 1)
    }
}

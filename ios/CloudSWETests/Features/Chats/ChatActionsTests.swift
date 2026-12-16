import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChatActionsTests {
    private let service = SampleService(.chats)

    private func load() async -> (ChatActions, SessionListStore) {
        let store = SessionListStore(service: service, now: { Sample.now })
        await store.chats.refresh()
        return (ChatActions(store: store), store)
    }

    @Test func renameTrimsCutsToLimitAndSkipsBlankOrUnchangedTitles() async throws {
        let (actions, store) = await load()
        let chat = try #require(store.chats.rows.first)
        actions.startRename(chat)
        #expect(actions.draft == chat.title)

        // Unchanged or blank drafts never call the server.
        await actions.saveRename(of: chat)
        actions.draft = "   "
        #expect(!actions.canSaveRename)
        await actions.saveRename(of: chat)
        #expect(service.calls(to: .updateSession).isEmpty)

        actions.draft = "  \(String(repeating: "a", count: 100))  "
        await actions.saveRename(of: chat)
        #expect(store.chats.rows.first?.title == String(repeating: "a", count: SessionLimits.title))
        #expect(actions.failure == nil)
    }

    @Test func aRefusedActionRecordsFailure() async throws {
        let (actions, store) = await load()
        let chat = try #require(store.chats.rows.first)
        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        await actions.archive(chat.id)
        #expect(actions.failure != nil)
    }
}

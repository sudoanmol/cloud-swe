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

    @Test func renamingSendsTheTrimmedTitle() async throws {
        let (actions, store) = await load()
        let chat = try #require(store.chats.rows.first)
        actions.startRename(chat)
        #expect(actions.draft == chat.title)
        actions.draft = "  Retry pushes  "
        await actions.saveRename(of: chat)
        #expect(store.chats.rows.first?.title == "Retry pushes")
        #expect(actions.failure == nil)
    }

    @Test func aBlankOrUnchangedTitleSendsNothing() async throws {
        let (actions, store) = await load()
        let chat = try #require(store.chats.rows.first)
        actions.startRename(chat)
        await actions.saveRename(of: chat)
        actions.draft = "   "
        #expect(!actions.canSaveRename)
        await actions.saveRename(of: chat)
        #expect(service.calls(to: .updateSession).isEmpty)
    }

    @Test func archivingMovesTheChatAndUnarchivingBringsItBack() async throws {
        let (actions, store) = await load()
        await store.archived.refresh()
        let chat = try #require(store.chats.rows.first)
        await actions.archive(chat.id)
        #expect(!store.chats.rows.contains { $0.id == chat.id })
        #expect(store.archived.rows.contains { $0.id == chat.id })
        await actions.unarchive(chat.id)
        #expect(store.chats.rows.contains { $0.id == chat.id })
    }

    @Test func aRefusedChangeKeepsTheRowAndSaysWhy() async throws {
        let (actions, store) = await load()
        let chat = try #require(store.chats.rows.first)
        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        await actions.archive(chat.id)
        #expect(store.chats.rows.contains { $0.id == chat.id })
        #expect(actions.failure?.title == "Couldn't archive the chat")
        #expect(actions.failure?.message.contains("still working") == true)
    }
}

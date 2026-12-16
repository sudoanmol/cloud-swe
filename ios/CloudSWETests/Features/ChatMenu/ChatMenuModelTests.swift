import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChatMenuModelTests {
    private let service = SampleService(.chats)
    private let session = SampleState.darkModeChat

    private func make() async -> (ChatMenuModel, SessionListStore) {
        let store = SessionListStore(service: service, now: { Sample.now })
        await store.chats.refresh()
        return (ChatMenuModel(store: store, service: service), store)
    }

    @Test func compactionSwallowsAlreadyRunningAndReportsOtherRefusals() async {
        let (model, _) = await make()
        service.onNext(.compact, .fail(.refusal(.compactionRunning)))
        await model.compact(session)
        #expect(model.failure == nil)
        #expect(!model.isCompacting)

        service.onNext(.compact, .fail(.refusal(.sandboxUnreachable)))
        await model.compact(session)
        #expect(model.failure != nil)
        #expect(!model.isCompacting)
    }

    // MARK: Archive

    @Test func archivingMovesTheChat() async throws {
        let (model, store) = await make()
        await store.archived.refresh()
        #expect(await model.archive(session) == nil)
        #expect(!store.chats.rows.contains { $0.id == SampleState.darkModeChat.id })
        #expect(store.archived.rows.contains { $0.id == SampleState.darkModeChat.id })
    }

    @Test func aRefusedArchiveKeepsTheChatAndSaysWhyToTheScreenThePersonIsOn() async throws {
        let (model, store) = await make()
        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        let refusal = await model.archive(session)
        #expect(store.chats.rows.contains { $0.id == SampleState.darkModeChat.id })
        #expect(refusal?.title == "Couldn't archive the chat")
        #expect(refusal?.message.contains("still working") == true)
        // The chat's own alert is not where the person is any more.
        #expect(model.failure == nil)
    }

    @Test func unarchivingPutsTheChatBackInChats() async throws {
        let (model, store) = await make()
        await store.archived.refresh()
        #expect(await model.archive(session) == nil)
        await model.unarchive(session)
        #expect(model.failure == nil)
        #expect(store.chats.rows.contains { $0.id == SampleState.darkModeChat.id })
        #expect(!store.archived.rows.contains { $0.id == SampleState.darkModeChat.id })
    }
}

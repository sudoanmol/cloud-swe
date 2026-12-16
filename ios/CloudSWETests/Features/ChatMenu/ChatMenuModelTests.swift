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

    // MARK: Rename

    @Test func renamingStartsWithTheChatsTitle() async {
        let (model, _) = await make()
        model.beginRename(session)
        #expect(model.draft == "Dark mode for the scoreboard")
        #expect(model.canSaveRename)
    }

    @Test func renamingSendsTheTrimmedTitleCutToTheLimit() async throws {
        let (model, store) = await make()
        model.beginRename(session)
        model.draft = "  \(String(repeating: "a", count: 100))  "
        await model.saveRename(of: session)
        let row = store.chats.rows.first { $0.id == SampleState.darkModeChat.id }
        #expect(row?.title == String(repeating: "a", count: SessionLimits.title))
        #expect(model.failure == nil)
    }

    @Test func aBlankOrUnchangedTitleSendsNothing() async {
        let (model, _) = await make()
        model.beginRename(session)
        await model.saveRename(of: session)
        model.draft = "   "
        #expect(!model.canSaveRename)
        await model.saveRename(of: session)
        #expect(service.calls(to: .updateSession).isEmpty)
    }

    @Test func aRefusedRenameSaysWhy() async {
        let (model, store) = await make()
        service.onNext(.updateSession, .fail(.refusal(.invalidRequest)))
        model.beginRename(session)
        model.draft = "Another title"
        await model.saveRename(of: session)
        #expect(model.failure?.title == "Couldn't rename the chat")
        #expect(model.failure?.message == "That request wasn't valid. Check it and try again.")
        let row = store.chats.rows.first { $0.id == SampleState.darkModeChat.id }
        #expect(row?.title == "Dark mode for the scoreboard")
    }

    // MARK: Compact

    @Test func compactingAsksTheServiceOnce() async {
        let (model, _) = await make()
        await model.compact(session)
        #expect(service.calls(to: .compact).count == 1)
        #expect(!model.isCompacting)
        #expect(model.failure == nil)
    }

    @Test func alreadyCompactingIsNotAFailure() async {
        let (model, _) = await make()
        service.onNext(.compact, .fail(.refusal(.compactionRunning)))
        await model.compact(session)
        #expect(model.failure == nil)
        #expect(!model.isCompacting)
    }

    @Test func aRefusedCompactionSaysWhy() async {
        let (model, _) = await make()
        service.onNext(.compact, .fail(.refusal(.sandboxUnreachable)))
        await model.compact(session)
        #expect(model.failure?.title == "Couldn't compact the context")
        #expect(model.failure?.message.contains("couldn't reach the sandbox") == true)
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

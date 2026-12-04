import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChatMenuModelTests {
    private let service = SampleService(.chats)

    private func make(
        _ session: Session, showsStop: Bool = false
    ) async -> (ChatMenuModel, SessionListStore, StopCounter) {
        let store = SessionListStore(service: service, now: { Sample.now })
        await store.chats.refresh()
        let counter = StopCounter()
        let model = ChatMenuModel(
            session: session, store: store, service: service, showsStop: showsStop,
            stop: { counter.count += 1 })
        return (model, store, counter)
    }

    // MARK: Rename

    @Test func renamingStartsWithTheChatsTitle() async {
        let (model, _, _) = await make(SampleState.darkModeChat)
        model.beginRename()
        #expect(model.draft == "Dark mode for the scoreboard")
        #expect(model.canSaveRename)
    }

    @Test func renamingSendsTheTrimmedTitleCutToTheLimit() async throws {
        let (model, store, _) = await make(SampleState.darkModeChat)
        model.beginRename()
        model.draft = "  \(String(repeating: "a", count: 100))  "
        await model.saveRename()
        let row = store.chats.rows.first { $0.id == SampleState.darkModeChat.id }
        #expect(row?.title == String(repeating: "a", count: SessionLimits.title))
        #expect(model.failure == nil)
    }

    @Test func aBlankOrUnchangedTitleSendsNothing() async {
        let (model, _, _) = await make(SampleState.darkModeChat)
        model.beginRename()
        await model.saveRename()
        model.draft = "   "
        #expect(!model.canSaveRename)
        await model.saveRename()
        #expect(service.calls(to: .updateSession).isEmpty)
    }

    @Test func aRefusedRenameSaysWhy() async {
        let (model, store, _) = await make(SampleState.darkModeChat)
        service.onNext(.updateSession, .fail(.refusal(.invalidRequest)))
        model.beginRename()
        model.draft = "Another title"
        await model.saveRename()
        #expect(model.failure?.title == "Couldn't rename the chat")
        #expect(model.failure?.message == "That request wasn't valid. Check it and try again.")
        let row = store.chats.rows.first { $0.id == SampleState.darkModeChat.id }
        #expect(row?.title == "Dark mode for the scoreboard")
    }

    // MARK: Compact

    @Test func compactingAsksTheServiceOnce() async {
        let (model, _, _) = await make(SampleState.darkModeChat)
        await model.compact()
        #expect(service.calls(to: .compact).count == 1)
        #expect(!model.isCompacting)
        #expect(model.failure == nil)
    }

    @Test func alreadyCompactingIsNotAFailure() async {
        let (model, _, _) = await make(SampleState.darkModeChat)
        service.onNext(.compact, .fail(.refusal(.compactionRunning)))
        await model.compact()
        #expect(model.failure == nil)
        #expect(!model.isCompacting)
    }

    @Test func aRefusedCompactionSaysWhy() async {
        let (model, _, _) = await make(SampleState.darkModeChat)
        service.onNext(.compact, .fail(.refusal(.sandboxUnreachable)))
        await model.compact()
        #expect(model.failure?.title == "Couldn't compact the context")
        #expect(model.failure?.message.contains("couldn't reach the sandbox") == true)
    }

    // MARK: Archive and stop

    @Test func archivingMovesTheChatAndAsksTheCallerToLeave() async throws {
        let (model, store, _) = await make(SampleState.darkModeChat)
        await store.archived.refresh()
        let archived = await model.archive()
        #expect(archived)
        #expect(!store.chats.rows.contains { $0.id == SampleState.darkModeChat.id })
        #expect(store.archived.rows.contains { $0.id == SampleState.darkModeChat.id })
    }

    @Test func aRefusedArchiveKeepsTheChatAndSaysWhy() async throws {
        let (model, store, _) = await make(SampleState.darkModeChat)
        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        let archived = await model.archive()
        #expect(!archived)
        #expect(store.chats.rows.contains { $0.id == SampleState.darkModeChat.id })
        #expect(model.failure?.title == "Couldn't archive the chat")
        #expect(model.failure?.message.contains("still working") == true)
    }

    @Test func stoppingHandsTheStopToTheComposer() async {
        let (model, _, counter) = await make(SampleState.retryChat, showsStop: true)
        #expect(model.showsStop)
        model.stopRun()
        #expect(counter.count == 1)
    }
}

@MainActor
private final class StopCounter {
    var count = 0
}

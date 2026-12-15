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

    @Test func archiveReturnsWhetherCallerShouldLeaveTheChat() async {
        let (model, store) = await make()
        await store.archived.refresh()

        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        #expect(await !model.archive(session))
        #expect(model.failure != nil)

        #expect(await model.archive(session))
    }
}

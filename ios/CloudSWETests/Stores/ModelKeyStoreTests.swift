import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ source: ModelCredentialSource = .noKey) -> (SampleService, ModelKeyStore) {
    var state = SampleState()
    state.modelCredential = Sample.credential(source)
    let service = SampleService(state)
    return (service, ModelKeyStore(service: service))
}

@Suite(.timeLimit(.minutes(1)))
struct ModelKeyStoreTests {
    @Test func loadsTheStatus() async {
        let (_, store) = makeStore()
        #expect(store.status == .loading)
        #expect(!store.needsKey)
        await store.refresh()
        #expect(store.status == .loaded(Sample.credential(.noKey)))
        #expect(store.needsKey)
    }

    @Test func savesAndDeletesWithoutKeepingTheKey() async throws {
        let (service, store) = makeStore()
        await store.refresh()
        try await store.set("sk-ant-marker")
        #expect(store.status.value?.source == .known(.client))
        #expect(!store.needsKey)
        #expect(service.calls.last == .setModelCredential(.anthropic, keyLength: 13))
        var kept = ""
        dump(store, to: &kept)
        dump(service.state, to: &kept)
        dump(service.calls, to: &kept)
        // The dump reaches the values held, so a kept key would show in it.
        #expect(kept.contains("anthropic"))
        #expect(!kept.contains("sk-ant-marker"))
        try await store.delete()
        #expect(store.status.value?.source == .known(.disabled))
        #expect(store.needsKey)
    }

    @Test func aRefusedKeyThrowsAndKeepsTheStatus() async {
        let (_, store) = makeStore()
        await store.refresh()
        let error = await serviceError { try await store.set("   ") }
        #expect(error?.code == .invalidRequest)
        #expect(store.needsKey)
    }

    @Test(arguments: [SampleRoute.setModelCredential, .deleteModelCredential])
    func aChangeWithNoAnswerThrows(route: SampleRoute) async {
        let (service, store) = makeStore(.client)
        await store.refresh()
        service.onNext(route, .fail(.noAnswer))
        let error = await serviceError {
            if route == .setModelCredential { try await store.set("key") } else { try await store.delete() }
        }
        #expect(error == .noAnswer)
        #expect(store.status == .loaded(Sample.credential(.client)))
    }

    @Test func aFailedRefreshFailsOnlyWithoutAStatus() async {
        let (service, store) = makeStore(.client)
        service.onNext(.modelCredential, .fail(.noAnswer))
        await store.refresh()
        #expect(store.status == .failed(.noAnswer))
        await store.refresh()
        service.onNext(.modelCredential, .fail(.noAnswer))
        await store.refresh()
        #expect(store.status == .loaded(Sample.credential(.client)))
        #expect(store.failure == .noAnswer)
        await store.refresh()
        #expect(store.failure == nil)
    }

    @Test func aRefreshAnsweredBeforeASaveCannotUndoIt() async throws {
        let (service, store) = makeStore()
        let gate = SampleGate()
        service.onNext(.modelCredential, .holdAnswer(gate))
        let stale = Task { await store.refresh() }
        await gate.arrived()
        try await store.set("key")
        gate.release()
        await stale.value
        #expect(store.status == .loaded(Sample.credential(.client)))
    }

    @Test func aCancelledRefreshChangesNothing() async {
        let (service, store) = makeStore()
        let gate = service.holdNext(.modelCredential)
        let load = Task { await store.refresh() }
        await gate.arrived()
        load.cancel()
        await load.value
        #expect(store.status == .loading)
    }
}

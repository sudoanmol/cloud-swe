import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ source: ModelCredentialSource = .noKey) -> (SampleService, ModelKeyStore) {
    var state = SampleState()
    state.modelKeys = [.google: source]
    let service = SampleService(state)
    return (service, ModelKeyStore(service: service))
}

private func google(_ source: ModelCredentialSource) -> Loadable<ModelCredentialStatus> {
    .loaded(Sample.credential(source, for: .google))
}

/// Runs `refresh` and cancels it while its request is on the way, as closing the screen that asked does.
func cancelled(_ service: SampleService, _ route: SampleRoute, _ refresh: @escaping @MainActor () async -> Void) async {
    let gate = service.holdNext(route)
    let load = Task { await refresh() }
    await gate.arrived()
    load.cancel()
    await load.value
}

@Suite(.timeLimit(.minutes(1)))
struct ModelKeyStoreTests {
    @Test func loadsSavesAndDeletesWithoutKeepingTheKey() async throws {
        let (service, store) = makeStore()
        #expect(store[.google].state == .loading)
        #expect(!store.needsKey(.google))
        await store.refresh()
        #expect(store[.google].state == google(.noKey))
        #expect(ModelProvider.allCases.allSatisfy(store.needsKey))

        try await store.set("AIza-marker", for: .google)
        #expect(store[.google].state == google(.client))
        #expect(ModelProvider.allCases.filter(store.needsKey) == [.anthropic, .openai])
        #expect(service.calls.last == .setModelCredential(.google, keyLength: 11))
        var kept = ""
        dump(store, to: &kept)
        dump(service.state, to: &kept)
        dump(service.calls, to: &kept)
        // The dump reaches the values held, so a kept key would show in it.
        #expect(kept.contains("anthropic"))
        #expect(!kept.contains("AIza-marker"))
        try await store.delete(.google)
        #expect(store[.google].state == google(.disabled))
        #expect(store.needsKey(.google))
    }

    @Test(arguments: [SampleRoute.setModelCredential, .deleteModelCredential])
    func aFailedChangeThrowsAndKeepsTheStatus(route: SampleRoute) async {
        let (service, store) = makeStore(.client)
        await store.refresh()
        service.onNext(route, .fail(.noAnswer))
        let error = await serviceError {
            if route == .setModelCredential {
                try await store.set("key", for: .google)
            } else {
                try await store.delete(.google)
            }
        }
        #expect(error == .noAnswer)
        #expect(store[.google].state == google(.client))
    }

    @Test func aFailedRefreshFailsOnlyWithoutAStatus() async {
        let (service, store) = makeStore(.client)
        service.onNext(.modelCredential, .fail(.noAnswer))
        await store[.google].refresh()
        #expect(store[.google].state == .failed(.noAnswer))
        await cancelled(service, .modelCredential) { await store[.google].refresh() }
        #expect(store.error == .noAnswer)
        await store[.google].refresh()
        #expect(store.error == nil)
        service.onNext(.modelCredential, .fail(.noAnswer))
        await store[.google].refresh()
        #expect(store[.google].state == google(.client))
        #expect(store[.google].error == .noAnswer)
        #expect(store[.openai].error == nil)
        await store.refresh()
        #expect(store.error == nil)
    }

    @Test func aRefreshAnsweredBeforeASaveCannotUndoIt() async throws {
        let (service, store) = makeStore()
        let gate = SampleGate()
        service.onNext(.modelCredential, .holdAnswer(gate))
        let stale = Task { await store[.google].refresh() }
        await gate.arrived()
        try await store.set("key", for: .google)
        gate.release()
        await stale.value
        #expect(store[.google].state == google(.client))
    }

    @Test func aCancelledRefreshChangesNothing() async {
        let (service, store) = makeStore()
        await cancelled(service, .modelCredential) { await store[.google].refresh() }
        #expect(store[.google].state == .loading)
    }
}

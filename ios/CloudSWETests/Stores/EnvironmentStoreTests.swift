import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ state: SampleState = .chats) -> (SampleService, EnvironmentStore) {
    let service = SampleService(state)
    return (service, EnvironmentStore(service: service, now: { Sample.now }))
}

@Suite(.timeLimit(.minutes(1)))
struct EnvironmentStoreTests {
    @Test func loadsInNameOrder() async {
        let (_, store) = makeStore()
        #expect(store.environments.state == .loading)
        await store.environments.refresh()
        #expect(store.environments.rows.map(\.name) == ["dev", "production", "staging"])
        #expect(store.environment(named: "staging")?.variables["NODE_ENV"]?.value == "staging")
        #expect(!store.environments.hasMore)
    }

    @Test func createsAndDeletes() async throws {
        let (_, store) = makeStore()
        await store.environments.refresh()
        try await store.create("preview")
        #expect(store.environments.rows.map(\.name) == ["dev", "preview", "production", "staging"])
        try await store.create("staging")
        #expect(store.environment(named: "staging")?.variables.count == 2)
        try await store.delete("preview")
        #expect(store.environments.rows.map(\.name) == ["dev", "production", "staging"])
    }

    @Test func eachChangeReadsTheListAgain() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        #expect(service.calls(to: .environments).count == 1)
        try await store.create("preview")
        await store.rereadSettled()
        try await store.setVariable("LOG_LEVEL", to: "debug", in: "preview")
        await store.rereadSettled()
        try await store.setNetworkSecret("TOKEN", value: "v", hosts: ["api.stripe.com"], in: "preview")
        await store.rereadSettled()
        try await store.deleteNetworkSecret("TOKEN", in: "preview")
        await store.rereadSettled()
        try await store.deleteVariable("LOG_LEVEL", in: "preview")
        await store.rereadSettled()
        try await store.delete("preview")
        await store.rereadSettled()
        #expect(service.calls(to: .environments).count == 7)
    }

    @Test func aChangeReturnsBeforeTheListIsReadAgain() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        let gate = service.holdNext(.environments)
        try await store.create("preview")
        #expect(store.environments.rows.map(\.name).contains("preview"))
        await gate.arrived()
        gate.release()
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name) == ["dev", "preview", "production", "staging"])
    }

    @Test func aChangeSomeoneElseMadeShowsAfterTheNextChange() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        service.update { $0.environments.removeAll { $0.name == "dev" } }
        try await store.create("preview")
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name) == ["preview", "production", "staging"])
    }

    @Test func aFailedReadAfterAChangeKeepsTheChange() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        service.onNext(.environments, .fail(.noAnswer))
        try await store.create("preview")
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name).contains("preview"))
        #expect(store.environments.isOffline)
    }

    @Test func setsAndDeletesAVariable() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        try await store.setVariable("LOG_LEVEL", to: "debug", in: "staging")
        #expect(store.environment(named: "staging")?.variables["LOG_LEVEL"]?.value == "debug")
        #expect(
            service.mutations.last == .setVariable("LOG_LEVEL", environment: "staging", SetVariableRequest(value: "debug")))
        try await store.deleteVariable("LOG_LEVEL", in: "staging")
        #expect(store.environment(named: "staging")?.variables["LOG_LEVEL"] == nil)
    }

    @Test func setsAndDeletesANetworkSecretWithoutKeepingItsValue() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        // The planted variable proves the search below can find a value.
        try await store.setVariable("PLANTED", to: "visible-marker", in: "dev")
        try await store.setNetworkSecret("OPENAI_API_KEY", value: "hidden-marker", hosts: ["api.openai.com"], in: "dev")
        let secret = try #require(store.environment(named: "dev")?.networkSecrets["OPENAI_API_KEY"])
        #expect(secret.hosts == ["api.openai.com"])
        #expect(secret.header == "Authorization")
        #expect(
            service.mutations.last
                == .setNetworkSecret(
                    "OPENAI_API_KEY", environment: "dev", hosts: ["api.openai.com"], header: "Authorization",
                    valueLength: 13))
        var kept = ""
        dump(store.environments.rows, to: &kept)
        dump(service.state, to: &kept)
        dump(service.calls, to: &kept)
        #expect(kept.contains("visible-marker"))
        #expect(!kept.contains("hidden-marker"))
        try await store.deleteNetworkSecret("OPENAI_API_KEY", in: "dev")
        #expect(store.environment(named: "dev")?.networkSecrets.isEmpty == true)
    }

    @Test func refusalsThrowAndChangeNothing() async {
        let (_, store) = makeStore()
        await store.environments.refresh()
        let before = store.environments.rows
        let codes = [
            await serviceError { try await store.create("Not Valid") },
            await serviceError { try await store.delete("gone") },
            await serviceError { try await store.setVariable("A", to: "1", in: "gone") },
            await serviceError { try await store.setVariable("STRIPE_API_KEY", to: "1", in: "staging") },
            await serviceError {
                try await store.setNetworkSecret("TOKEN", value: "v", hosts: ["github.com"], in: "staging")
            },
            await serviceError {
                try await store.setNetworkSecret("NODE_ENV", value: "v", hosts: ["api.stripe.com"], in: "staging")
            },
        ].map { $0?.code }
        #expect(
            codes == [
                .invalidRequest, .environmentNotFound, .environmentNotFound, .secretNameConflict, .invalidHost,
                .secretNameConflict,
            ])
        #expect(store.environments.rows == before)
    }

    @Test(arguments: [
        SampleRoute.putEnvironment, .deleteEnvironment, .setVariable, .deleteVariable, .setNetworkSecret,
        .deleteNetworkSecret,
    ])
    func aCallWithNoAnswerThrows(route: SampleRoute) async {
        let (service, store) = makeStore()
        await store.environments.refresh()
        let before = store.environments.rows
        service.onNext(route, .fail(.noAnswer))
        let error = await serviceError {
            switch route {
            case .putEnvironment: try await store.create("new")
            case .deleteEnvironment: try await store.delete("dev")
            case .setVariable: try await store.setVariable("A", to: "1", in: "dev")
            case .deleteVariable: try await store.deleteVariable("NODE_ENV", in: "dev")
            case .setNetworkSecret:
                try await store.setNetworkSecret("T", value: "v", hosts: ["api.stripe.com"], in: "dev")
            default: try await store.deleteNetworkSecret("STRIPE_API_KEY", in: "staging")
            }
        }
        #expect(error == .noAnswer)
        #expect(store.environments.rows == before)
    }

    @Test func offlineKeepsTheList() async {
        let (service, store) = makeStore()
        service.onNext(.environments, .fail(.noAnswer))
        await store.environments.refresh()
        #expect(store.environments.state == .failed(.noAnswer))
        await store.environments.refresh()
        service.onNext(.environments, .fail(.noAnswer))
        await store.environments.refresh()
        #expect(store.environments.isOffline)
        #expect(store.environments.rows.count == 3)
    }

    @Test func aRefreshAnsweredBeforeAChangeCannotUndoIt() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        let gate = SampleGate()
        service.onNext(.environments, .holdAnswer(gate))
        let stale = Task { await store.environments.refresh() }
        await gate.arrived()
        try await store.setVariable("LOG_LEVEL", to: "debug", in: "dev")
        try await store.delete("production")
        gate.release()
        await stale.value
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name) == ["dev", "staging"])
        #expect(store.environment(named: "dev")?.variables["LOG_LEVEL"]?.value == "debug")
    }
}

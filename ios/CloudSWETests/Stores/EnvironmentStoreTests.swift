import Foundation
import Testing

@testable import CloudSWE

private func makeStore(_ state: SampleState = .chats) -> (SampleService, EnvironmentStore) {
    let service = SampleService(state)
    return (service, EnvironmentStore(service: service, now: { Sample.now }))
}

@Suite(.timeLimit(.minutes(1)))
struct EnvironmentStoreTests {
    @Test func mutationsUpdateRowsAndRefreshTheList() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        try await store.create("preview")
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name) == ["dev", "preview", "production", "staging"])

        try await store.setVariable("LOG_LEVEL", to: "debug", in: "preview")
        await store.rereadSettled()
        #expect(store.environment(named: "preview")?.variables["LOG_LEVEL"]?.value == "debug")
        #expect(
            service.mutations.last == .setVariable("LOG_LEVEL", environment: "preview", SetVariableRequest(value: "debug")))

        try await store.deleteVariable("LOG_LEVEL", in: "preview")
        await store.rereadSettled()
        #expect(store.environment(named: "preview")?.variables["LOG_LEVEL"] == nil)

        // An external change on the server shows up because each mutation reads the list again.
        service.update { $0.environments.removeAll { $0.name == "dev" } }
        try await store.delete("preview")
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name) == ["production", "staging"])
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

    @Test func aFailedReadAfterAChangeKeepsTheChange() async throws {
        let (service, store) = makeStore()
        await store.environments.refresh()
        service.onNext(.environments, .fail(.noAnswer))
        try await store.create("preview")
        await store.rereadSettled()
        #expect(store.environments.rows.map(\.name).contains("preview"))
        #expect(store.environments.isOffline)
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
        #expect(secret.format == "Bearer {key}")
        #expect(
            service.mutations.last
                == .setNetworkSecret(
                    "OPENAI_API_KEY", environment: "dev", hosts: ["api.openai.com"], header: .standard,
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

    @Test func aSecretKeepsItsHeaderAndIsRefusedOverTheHostLimitOrInAHeaderInUse() async throws {
        let (_, store) = makeStore()
        await store.environments.refresh()
        let header = try #require(SecretHeader("X-Api-Key: {key}"))
        try await store.setNetworkSecret("FIRST", value: "v", hosts: ["one.example.com"], header: header, in: "dev")
        let kept = try #require(store.environment(named: "dev")?.networkSecrets["FIRST"])
        #expect(SecretHeader(name: kept.header, format: kept.format) == header)

        let conflict = await serviceError {
            let same = SecretHeader(name: "x-api-key", format: "{key}")
            try await store.setNetworkSecret("SECOND", value: "v", hosts: ["one.example.com"], header: same, in: "dev")
        }
        #expect(conflict == .refusal(.networkHeaderConflict))

        let limit = await serviceError {
            let more = (0..<EnvironmentLimits.hosts).map { "more\($0).example.com" }
            try await store.setNetworkSecret("THIRD", value: "v", hosts: more, in: "dev")
        }
        #expect(limit == .refusal(.networkHostLimit))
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

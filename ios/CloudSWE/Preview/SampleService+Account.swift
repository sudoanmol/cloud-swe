#if DEBUG
import Foundation

/// Environments, the account, its repositories and the model key.
nonisolated extension SampleService {
    func environments() async throws -> ListEnvironmentsResponse {
        try await answer(.environments) { box in
            ListEnvironmentsResponse(environments: box.state.environments.sorted { $0.name < $1.name })
        }
    }

    func putEnvironment(_ name: String) async throws -> EnvironmentView {
        try await answer(.putEnvironment(name)) { box in
            if let held = box.state.environments.first(where: { $0.name == name }) { return held }
            try require(EnvironmentRules.environmentNameProblem(name) == nil, else: .invalidRequest)
            try require(box.state.environments.count < EnvironmentLimits.environments, else: .environmentLimit)
            let environment = Sample.environment(name, variables: [:], secrets: [:], at: box.now)
            box.state.environments.append(environment)
            return environment
        }
    }

    func deleteEnvironment(_ name: String) async throws {
        try await answer(.deleteEnvironment(name)) { box in
            let index = try box.environment(name)
            box.state.environments.remove(at: index)
        }
    }

    func setVariable(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView {
        try await answer(.setVariable(key, environment: environment, value: value)) { box in
            try box.changeEnvironment(environment) { held in
                let problem = EnvironmentRules.nameProblem(key) ?? EnvironmentRules.variableValueProblem(value)
                try require(problem == nil, else: .invalidRequest)
                try require(held.networkSecrets[key] == nil, else: .secretNameConflict)
                let isFull = held.variables.count >= EnvironmentLimits.variables
                try require(held.variables[key] != nil || !isFull, else: .environmentLimit)
                held.variables[key] = .init(value: value, updatedAt: held.updatedAt)
            }
        }
    }

    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await answer(.deleteVariable(key, environment: environment)) { box in
            try box.changeEnvironment(environment) { $0.variables[key] = nil }
        }
    }

    func setNetworkSecret(_ key: String, in environment: String, to value: String) async throws -> EnvironmentView {
        let call = SampleCall.setNetworkSecret(key, environment: environment, valueLength: value.count)
        return try await answer(call) { box in
            try box.saveNetworkSecret(key, in: environment, value: value)
        }
    }

    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await answer(.deleteNetworkSecret(key, environment: environment)) { box in
            try box.changeEnvironment(environment) { $0.networkSecrets[key] = nil }
        }
    }

    // MARK: The account and its repositories

    func account() async throws -> AccountResponse {
        try await answer(.account) { AccountResponse(github: $0.state.account) }
    }

    func repositories() async throws -> ListRepositoriesResponse {
        try await answer(.repositories) { ListRepositoriesResponse(repositories: $0.state.repositories) }
    }

    // MARK: The models and their keys

    func models() async throws -> ListModelsResponse {
        try await answer(.models) { box in
            Sample.models(configured: Set(ModelProvider.allCases.filter { box.state.credential($0).configured }))
        }
    }

    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await answer(.modelCredential(provider)) { $0.state.credential(provider) }
    }

    /// The key is checked for being there, then forgotten.
    func setModelCredential(_ provider: ModelProvider, to key: String) async throws -> ModelCredentialStatus {
        try await answer(.setModelCredential(provider, keyLength: key.count)) { box in
            try require(!key.isBlank, else: .invalidRequest)
            box.state.modelKeys[provider] = .client
            return box.state.credential(provider)
        }
    }

    func deleteModelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await answer(.deleteModelCredential(provider)) { box in
            box.state.modelKeys[provider] = .disabled
            return box.state.credential(provider)
        }
    }
}

nonisolated extension SampleBox {
    /// Where the environment is held.
    func environment(_ name: String) throws -> Int {
        try require(state.environments.firstIndex { $0.name == name }, else: .environmentNotFound)
    }

    mutating func changeEnvironment(
        _ name: String, _ edit: (inout EnvironmentView) throws -> Void
    ) throws -> EnvironmentView {
        let index = try environment(name)
        state.environments[index].updatedAt = now
        try edit(&state.environments[index])
        return state.environments[index]
    }

    /// Keeps a network secret's name and adds the hosts it may go to. The value is checked and dropped; nil allows the
    /// one the environment holds.
    mutating func saveNetworkSecret(
        _ key: String, in name: String, value: String?, hosts: [String] = []
    ) throws -> EnvironmentView {
        try changeEnvironment(name) { environment in
            let held = environment.networkSecrets[key]
            if let value {
                let problem = EnvironmentRules.nameProblem(key) ?? EnvironmentRules.secretValueProblem(value)
                try require(problem == nil, else: .invalidRequest)
            } else {
                try require(held != nil, else: .networkSecretMissing)
            }
            try require(environment.variables[key] == nil, else: .secretNameConflict)
            let isFull = environment.networkSecrets.count >= EnvironmentLimits.networkSecrets
            try require(held != nil || !isFull, else: .environmentLimit)
            let known = held?.hosts ?? []
            environment.networkSecrets[key] = .init(
                hosts: known + hosts.filter { !known.contains($0) }, header: held?.header ?? Sample.header,
                format: held?.format ?? Sample.format, updatedAt: environment.updatedAt)
            let allHosts = Set(environment.networkSecrets.values.flatMap(\.hosts))
            try require(allHosts.count <= EnvironmentLimits.hosts, else: .networkHostLimit)
        }
    }
}
#endif

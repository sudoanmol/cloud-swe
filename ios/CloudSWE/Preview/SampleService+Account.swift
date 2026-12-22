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
            guard name.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,39}/) != nil else {
                throw ServiceError.refusal(.invalidRequest)
            }
            guard box.state.environments.count < EnvironmentLimits.environments else {
                throw ServiceError.refusal(.environmentLimit)
            }
            let environment = Sample.environment(name, variables: [:], secrets: [:], at: box.now)
            box.state.environments.append(environment)
            return environment
        }
    }

    func deleteEnvironment(_ name: String) async throws {
        try await answer(.deleteEnvironment(name)) { box in
            _ = try box.state.environment(name)
            box.state.environments.removeAll { $0.name == name }
        }
    }

    func setVariable(
        _ key: String, in environment: String, _ request: SetVariableRequest
    ) async throws -> EnvironmentView {
        try await answer(.setVariable(key, environment: environment, request)) { box in
            let now = box.now
            return try box.state.changeEnvironment(environment) { variables, secrets in
                guard Sample.isSecretName(key), request.value.utf8.count <= EnvironmentLimits.variableBytes else {
                    throw ServiceError.refusal(.invalidRequest)
                }
                if secrets[key] != nil { throw ServiceError.refusal(.secretNameConflict) }
                if variables[key] == nil, variables.count >= EnvironmentLimits.variables {
                    throw ServiceError.refusal(.environmentLimit)
                }
                variables[key] = .init(value: request.value, updatedAt: now, updatedBy: .client)
            }
        }
    }

    func deleteVariable(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await answer(.deleteVariable(key, environment: environment)) { box in
            try box.state.changeEnvironment(environment) { variables, _ in variables[key] = nil }
        }
    }

    func setNetworkSecret(
        _ key: String, in environment: String, _ request: SetNetworkSecretRequest
    ) async throws -> EnvironmentView {
        let header = SecretHeader(name: request.header, format: request.format)
        let call = SampleCall.setNetworkSecret(
            key, environment: environment, hosts: request.hosts, header: header,
            valueLength: request.value.count)
        return try await answer(call) { box in
            try box.state.saveNetworkSecret(
                key, in: environment, value: request.value, hosts: request.hosts, header: header)
        }
    }

    func deleteNetworkSecret(_ key: String, in environment: String) async throws -> EnvironmentView {
        try await answer(.deleteNetworkSecret(key, environment: environment)) { box in
            try box.state.changeEnvironment(environment) { _, secrets in secrets[key] = nil }
        }
    }

    // MARK: The account and its repositories

    func account() async throws -> AccountResponse {
        try await answer(.account) { box in AccountResponse(github: box.state.account) }
    }

    func repositories() async throws -> ListRepositoriesResponse {
        try await answer(.repositories) { box in ListRepositoriesResponse(repositories: box.state.repositories) }
    }

    // MARK: The models and their keys

    func models() async throws -> ListModelsResponse {
        try await answer(.models) { box in
            Sample.models(configured: Set(ModelProvider.allCases.filter { box.state.credential($0).configured }))
        }
    }

    func modelCredential(_ provider: ModelProvider) async throws -> ModelCredentialStatus {
        try await answer(.modelCredential(provider)) { box in box.state.credential(provider) }
    }

    /// The key is checked for being there, then forgotten.
    func setModelCredential(
        _ provider: ModelProvider, _ request: SetModelCredentialRequest
    ) async throws -> ModelCredentialStatus {
        try await answer(.setModelCredential(provider, keyLength: request.key.count)) { box in
            guard !request.key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw ServiceError.refusal(.invalidRequest)
            }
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

nonisolated extension SampleState {
    func environment(_ name: String) throws -> EnvironmentView {
        guard let environment = environments.first(where: { $0.name == name }) else {
            throw ServiceError.refusal(.environmentNotFound)
        }
        return environment
    }

    mutating func changeEnvironment(
        _ name: String,
        _ edit: (inout [String: EnvironmentView.Variable], inout [String: EnvironmentView.NetworkSecret]) throws -> Void
    ) throws -> EnvironmentView {
        let held = try environment(name)
        var variables = held.variables
        var secrets = held.networkSecrets
        try edit(&variables, &secrets)
        let changed = EnvironmentView(
            name: name, variables: variables, networkSecrets: secrets, createdAt: held.createdAt, updatedAt: now)
        environments = environments.map { $0.name == name ? changed : $0 }
        return changed
    }

    /// Keeps a network secret's name, hosts and header. The value is checked and dropped.
    mutating func saveNetworkSecret(
        _ key: String, in name: String, value: String, hosts: [String], header: SecretHeader
    ) throws -> EnvironmentView {
        let now = now
        return try changeEnvironment(name) { variables, secrets in
            guard !hosts.isEmpty, hosts.count <= EnvironmentLimits.hosts, hosts.allSatisfy(Sample.isSecretHost) else {
                throw ServiceError.refusal(.invalidHost)
            }
            guard Sample.isSecretName(key), !value.isEmpty, value.count <= EnvironmentLimits.networkSecretLength,
                !value.contains(where: \.isNewline)
            else { throw ServiceError.refusal(.invalidRequest) }
            if variables[key] != nil { throw ServiceError.refusal(.secretNameConflict) }
            if secrets[key] == nil, secrets.count >= EnvironmentLimits.networkSecrets {
                throw ServiceError.refusal(.environmentLimit)
            }
            let others = secrets.filter { $0.key != key }.values
            let sameHeader = others.filter { $0.header.lowercased() == header.name.lowercased() }
            if !Set(sameHeader.flatMap(\.hosts)).isDisjoint(with: hosts) {
                throw ServiceError.refusal(.networkHeaderConflict)
            }
            if Set(hosts + others.flatMap(\.hosts)).count > EnvironmentLimits.hosts {
                throw ServiceError.refusal(.networkHostLimit)
            }
            secrets[key] = .init(hosts: hosts, header: header.name, format: header.format, updatedAt: now)
        }
    }
}

nonisolated extension Sample {
    static func isSecretName(_ name: String) -> Bool {
        name.wholeMatch(of: /[A-Za-z_][A-Za-z0-9_]{0,127}/) != nil
    }

    /// A lowercase DNS name that isn't an address or one of the hosts the proxy never takes.
    static func isSecretHost(_ host: String) -> Bool {
        host.wholeMatch(of: /([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*/) != nil
            && !EnvironmentLimits.excludedHosts.contains(host)
    }
}
#endif

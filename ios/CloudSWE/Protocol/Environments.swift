import Foundation

typealias SecretRequestID = Identifier<SecretRequest>

/// `ENVIRONMENT_LIMITS` and the rules for names and hosts, so the app can refuse what the server would.
nonisolated enum EnvironmentLimits {
    static let environments = 20
    static let variables = 50
    static let networkSecrets = 20
    /// Across all of an environment's network secrets, not for each one.
    static let hosts = 7
    /// A variable's value in UTF-8 bytes.
    static let variableBytes = 4096
    /// Also the longest header, which what `format` adds counts towards.
    static let networkSecretLength = 2048
}

/// An account environment as the app sees it. Network secrets are write-only: no value and no placeholder.
nonisolated struct EnvironmentView: Hashable, Sendable, Decodable, Identifiable {
    /// A normal secret: visible to the app and the agent.
    struct Variable: Hashable, Sendable, Decodable {
        let value: String
        let updatedAt: Date
    }

    struct NetworkSecret: Hashable, Sendable, Decodable {
        /// Where the person has allowed it to go; empty until an agent has asked.
        let hosts: [String]
        let header: String
        let format: String
        let updatedAt: Date
    }

    let name: String
    var variables: [String: Variable]
    var networkSecrets: [String: NetworkSecret]
    let createdAt: Date
    var updatedAt: Date

    var id: String { name }
}

/// `GET /v1/environments`.
nonisolated struct ListEnvironmentsResponse: Hashable, Sendable, Decodable {
    let environments: [EnvironmentView]
}

/// The agent's request to send a network secret to some hosts: the name, the hosts, the header and its reason. Never a
/// value.
nonisolated struct SecretRequest: Hashable, Sendable, Decodable, Identifiable {
    enum State: String, Hashable, Sendable, Decodable {
        case pending, provided, declined
    }

    let id: SecretRequestID
    let environment: String
    let name: String
    /// What the agent asked for. Show them plainly: an injected agent could ask for a hostile host.
    let hosts: [String]
    let header: String
    let format: String
    /// True when the environment already holds the key, so the person only allows the hosts.
    let saved: Bool?
    let reason: String
    var state: Open<State>
    let createdAt: Date
}

/// `POST /v1/sessions/:sessionId/secret-requests/:requestId`: the key, leave to send the saved one, or a decline.
nonisolated enum AnswerSecretRequest: Hashable, Sendable, Encodable {
    case provide(value: String)
    case allow
    case decline

    private enum CodingKeys: CodingKey { case value, allow, decline }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .provide(let value):
            try container.encode(value, forKey: .value)
        case .allow:
            try container.encode(true, forKey: .allow)
        case .decline:
            try container.encode(true, forKey: .decline)
        }
    }
}

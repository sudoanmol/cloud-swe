import Foundation

nonisolated enum SecretRequestTag {}
typealias SecretRequestID = Identifier<SecretRequestTag>

/// `ENVIRONMENT_LIMITS` and the rules for names and hosts, so the app can refuse what the server would.
nonisolated enum EnvironmentLimits {
    static let environments = 20
    static let variables = 50
    static let networkSecrets = 20
    /// Across all of an environment's network secrets, not for each one.
    static let hosts = 8
    static let hostLength = 253
    static let secretNameLength = 128
    /// A variable's value in UTF-8 bytes.
    static let variableBytes = 4096
    /// Also the longest header, which what `format` adds counts towards.
    static let networkSecretLength = 2048
    /// An environment name is lowercase letters, digits and dashes, starts with a letter or digit, and is this long.
    static let nameLength = 40
    /// The header a network secret goes in when none is given.
    static let defaultHeader = "Authorization"
    /// What that header holds when nothing else is said, with `{key}` where the secret goes.
    static let defaultFormat = "Bearer {key}"
    /// Hosts a network secret can never be sent to: GitHub's and the package registries.
    static let excludedHosts: Set<String> = [
        "github.com", "api.github.com", "uploads.github.com", "codeload.github.com",
        "objects.githubusercontent.com", "raw.githubusercontent.com", "registry.npmjs.org", "pypi.org",
        "files.pythonhosted.org", "index.crates.io", "proxy.golang.org", "jsr.io", "npm.jsr.io",
    ]
}

/// `SECRET_REQUEST_LIMITS`.
nonisolated enum SecretRequestLimits {
    static let reason = 1000
}

/// An account environment as the app sees it. Network secrets are write-only: no value and no placeholder.
nonisolated struct EnvironmentView: Hashable, Sendable, Codable, Identifiable {
    /// A normal secret: visible to the app and the agent.
    struct Variable: Hashable, Sendable, Codable {
        let value: String
        let updatedAt: Date
        let updatedBy: UpdatedBy
    }

    struct NetworkSecret: Hashable, Sendable, Codable {
        let hosts: [String]
        let header: String
        let format: String
        let updatedAt: Date
    }

    let name: String
    let variables: [String: Variable]
    let networkSecrets: [String: NetworkSecret]
    let createdAt: Date
    let updatedAt: Date

    var id: String { name }
}

/// Who last set a variable: the app, or the agent in a session.
nonisolated enum UpdatedBy: Hashable, Sendable, Codable {
    case client
    case session(SessionID)
    case unknown(UnknownVariant)

    private enum CodingKeys: String, CodingKey { case kind, sessionId }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "client": self = .client
        case "session": self = .session(try container.decode(SessionID.self, forKey: .sessionId))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .client:
            try container.encode("client", forKey: .kind)
        case .session(let id):
            try container.encode("session", forKey: .kind)
            try container.encode(id, forKey: .sessionId)
        case .unknown:
            break
        }
    }
}

/// `GET /v1/environments`.
nonisolated struct ListEnvironmentsResponse: Hashable, Sendable, Codable {
    let environments: [EnvironmentView]
}

/// `PUT /v1/environments/:name` creates the environment; its body is `{}`.
nonisolated struct PutEnvironmentRequest: Hashable, Sendable, Encodable {}

/// `PUT /v1/environments/:name/variables/:key`.
nonisolated struct SetVariableRequest: Hashable, Sendable, Encodable {
    var value: String
}

/// `PUT /v1/environments/:name/network-secrets/:key`.
nonisolated struct SetNetworkSecretRequest: Hashable, Sendable, Encodable {
    var value: String
    var hosts: [String]
    var header: String = EnvironmentLimits.defaultHeader
    var format: String = EnvironmentLimits.defaultFormat
}

/// The agent's request for a network secret: the name, the hosts it asked for, the header and its reason. Never a value.
nonisolated struct SecretRequest: Hashable, Sendable, Codable, Identifiable {
    enum State: String, Hashable, Sendable, Codable, CaseIterable {
        case pending, provided, declined
    }

    let id: SecretRequestID
    let environment: String
    let name: String
    /// What the agent asked for. Show them plainly: an injected agent could ask for a hostile host.
    let hosts: [String]
    let header: String
    let format: String
    let reason: String
    let state: Open<State>
    /// What the user confirmed, possibly edited.
    let confirmedHosts: [String]?
    let createdAt: Date
    let decidedAt: Date?
}

/// `POST /v1/sessions/:sessionId/secret-requests/:requestId`: the value and the confirmed hosts, or a decline.
nonisolated enum AnswerSecretRequest: Hashable, Sendable, Encodable {
    case provide(value: String, hosts: [String])
    case decline

    private enum CodingKeys: String, CodingKey { case value, hosts, decline }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .provide(let value, let hosts):
            try container.encode(value, forKey: .value)
            try container.encode(hosts, forKey: .hosts)
        case .decline:
            try container.encode(true, forKey: .decline)
        }
    }
}

import Foundation

nonisolated enum SecretRequestTag {}
typealias SecretRequestID = Identifier<SecretRequestTag>

/// `ENVIRONMENT_LIMITS` and the rules for names and hosts, so the app can refuse what the server would.
nonisolated enum EnvironmentLimits {
    static let environments = 20
    static let variables = 50
    static let networkSecrets = 20
    static let hosts = 10
    static let hostLength = 253
    static let secretNameLength = 128
    /// A variable's value in UTF-8 bytes.
    static let variableBytes = 4096
    static let networkSecretLength = 8192
    /// An environment name is lowercase letters, digits and dashes, starts with a letter or digit, and is this long.
    static let nameLength = 40
    /// The header a network secret goes in when none is given.
    static let defaultHeader = "Authorization"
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
}

/// The agent's request for a network secret: the name, the hosts it asked for, the header and its reason. Never a value.
nonisolated struct SecretRequest: Hashable, Sendable, Codable, Identifiable {
    enum State: Hashable, Sendable {
        case pending
        /// What the user confirmed, possibly edited, and when.
        case provided(confirmedHosts: [String], decidedAt: Date)
        case declined(decidedAt: Date)
        case unknown(UnknownVariant)

        var isPending: Bool {
            if case .pending = self { true } else { false }
        }
    }

    let id: SecretRequestID
    let environment: String
    let name: String
    /// What the agent asked for. Show them plainly: an injected agent could ask for a hostile host.
    let hosts: [String]
    let header: String
    let reason: String
    let createdAt: Date
    let state: State

    private enum CodingKeys: String, CodingKey {
        case id, environment, name, hosts, header, reason, createdAt, state, confirmedHosts, decidedAt
    }

    init(
        id: SecretRequestID, environment: String, name: String, hosts: [String], header: String, reason: String,
        createdAt: Date, state: State
    ) {
        self.id = id
        self.environment = environment
        self.name = name
        self.hosts = hosts
        self.header = header
        self.reason = reason
        self.createdAt = createdAt
        self.state = state
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(SecretRequestID.self, forKey: .id)
        environment = try container.decode(String.self, forKey: .environment)
        name = try container.decode(String.self, forKey: .name)
        hosts = try container.decode([String].self, forKey: .hosts)
        header = try container.decode(String.self, forKey: .header)
        reason = try container.decode(String.self, forKey: .reason)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        let tag = try container.decode(String.self, forKey: .state)
        switch tag {
        case "pending":
            state = .pending
        case "provided":
            state = .provided(
                confirmedHosts: try container.decode([String].self, forKey: .confirmedHosts),
                decidedAt: try container.decode(Date.self, forKey: .decidedAt)
            )
        case "declined":
            state = .declined(decidedAt: try container.decode(Date.self, forKey: .decidedAt))
        default:
            state = .unknown(try UnknownVariant(from: decoder, tag: tag))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = state { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(environment, forKey: .environment)
        try container.encode(name, forKey: .name)
        try container.encode(hosts, forKey: .hosts)
        try container.encode(header, forKey: .header)
        try container.encode(reason, forKey: .reason)
        try container.encode(createdAt, forKey: .createdAt)
        switch state {
        case .pending:
            try container.encode("pending", forKey: .state)
        case .provided(let confirmedHosts, let decidedAt):
            try container.encode("provided", forKey: .state)
            try container.encode(confirmedHosts, forKey: .confirmedHosts)
            try container.encode(decidedAt, forKey: .decidedAt)
        case .declined(let decidedAt):
            try container.encode("declined", forKey: .state)
            try container.encode(decidedAt, forKey: .decidedAt)
        case .unknown:
            break
        }
    }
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

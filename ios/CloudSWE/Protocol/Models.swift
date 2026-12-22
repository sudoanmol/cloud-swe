import Foundation

/// The model providers a session may use. Requests only; `Session.model.provider` is a plain string.
nonisolated enum ModelProvider: String, Hashable, Sendable, Codable, CaseIterable {
    case anthropic
}

/// The models a session may run, in the picker's order (`MODEL_IDS`). Requests only: `Session.model.id` is a plain
/// string, because a newer server may run one this app doesn't list.
nonisolated enum ModelID: String, Hashable, Sendable, Codable, CaseIterable, Identifiable {
    case opus = "claude-opus-5-6"
    case sonnet = "claude-sonnet-5-6"
    case haiku = "claude-haiku-5-5"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .opus: "Opus 5.6"
        case .sonnet: "Sonnet 5.6"
        case .haiku: "Haiku 5.5"
        }
    }
}

/// How hard the model thinks. All three models take all five; there is no "off".
nonisolated enum ThinkingEffort: String, Hashable, Sendable, Codable, CaseIterable, Identifiable {
    case low
    case medium
    case high
    case xhigh
    case max

    /// What the server uses when a creation leaves the effort out (`DEFAULT_EFFORT`).
    static let `default`: ThinkingEffort = .high

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .xhigh: "Extra high"
        case .max: "Max"
        }
    }
}

/// A model choice as the app sends it, at creation or in `PATCH /v1/sessions/:sessionId`. Without an effort, creation
/// uses `ThinkingEffort.default` and a change keeps the session's effort.
nonisolated struct ModelChoice: Hashable, Sendable, Codable {
    var provider: ModelProvider = .anthropic
    var id: ModelID
    var effort: ThinkingEffort?
}

/// `GET /v1/models`: every provider in the picker's order. Providers and efforts are plain strings, because a newer
/// server may offer ones this app doesn't list.
nonisolated struct ListModelsResponse: Hashable, Sendable, Codable {
    let providers: [Provider]

    struct Provider: Hashable, Sendable, Codable {
        let provider: String
        /// Whether the provider's key is set. Without one its models can be shown but not run.
        let configured: Bool
        let models: [Model]
    }

    struct Model: Hashable, Sendable, Codable, Identifiable {
        let id: String
        let name: String
        /// What a chat may fill before it is compacted.
        let contextWindow: Int
        let efforts: [String]
    }
}

import Foundation

/// The model providers the app has a key screen for, in the server's order. Requests only: a response names its provider
/// with a plain string, because a newer server may use one this app doesn't know.
nonisolated enum ModelProvider: String, Hashable, Sendable, Codable, CaseIterable, Identifiable {
    case anthropic
    case google
    case openai

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .anthropic: "Anthropic"
        case .google: "Google"
        case .openai: "OpenAI"
        }
    }
}

/// How hard the model thinks. A model takes some of these (`ListModelsResponse.Model.efforts`); there is no "off".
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
    var provider: ModelProvider
    /// One the server lists for that provider in `GET /v1/models`.
    var id: String
    var effort: ThinkingEffort?

    /// What a new chat starts on until the person picks another default.
    static let standard = ModelChoice(provider: .anthropic, id: "claude-opus-5-6", effort: .default)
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

        /// "Opus 5.6" for "Claude Opus 5.6": the pickers name the provider above its models.
        var displayName: String {
            name.hasPrefix("Claude ") ? String(name.dropFirst("Claude ".count)) : name
        }
    }
}

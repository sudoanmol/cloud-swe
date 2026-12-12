import Foundation

/// The model providers a session may use. Requests only; `Session.model.provider` is a plain string.
nonisolated enum ModelProvider: String, Hashable, Sendable, Codable, CaseIterable {
    case anthropic
}

/// The models a session may run, in the picker's order (`MODEL_IDS`). Requests only: `Session.model.id` is a plain
/// string, because a newer server may run one this app doesn't list.
nonisolated enum ModelID: String, Hashable, Sendable, Codable, CaseIterable, Identifiable {
    case opus = "claude-opus-5-5"
    case sonnet = "claude-sonnet-5-5"
    case haiku = "claude-haiku-5-5"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .opus: "Opus 5.5"
        case .sonnet: "Sonnet 5.5"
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
nonisolated struct ModelChoice: Hashable, Sendable, Encodable {
    var provider: ModelProvider = .anthropic
    var id: ModelID
    var effort: ThinkingEffort?
}

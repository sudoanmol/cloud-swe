import Foundation

/// Where the server's key for a model provider comes from.
nonisolated enum ModelCredentialSource: String, Hashable, Sendable, Codable {
    /// A key the user saved.
    case client
    /// The server's own key.
    case server
    /// The user deleted their key; the server's own is not used.
    case disabled
    /// No key anywhere (`none` on the wire, renamed so it can't be mistaken for `Optional.none`).
    case noKey = "none"
}

/// `GET`, `PUT` and `DELETE /v1/credentials/models/:provider`. Never the key itself.
nonisolated struct ModelCredentialStatus: Hashable, Sendable, Codable {
    let provider: String
    let source: Open<ModelCredentialSource>
    let configured: Bool
}

/// `POST /v1/auth/exchange`: the token the app sends as `Authorization: Bearer <token>`.
nonisolated struct AuthToken: Hashable, Sendable, Decodable {
    let token: String
}

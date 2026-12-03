import Foundation

/// Where the server's model key comes from.
nonisolated enum ModelCredentialSource: String, Hashable, Sendable, Codable, CaseIterable {
    /// A key the user saved.
    case client
    /// The server's own key.
    case worker
    /// The user deleted their key; the server's own is not used.
    case disabled
    /// No key anywhere (`none` on the wire, renamed so it can't be mistaken for `Optional.none`).
    case noKey = "none"
}

/// `GET`, `PUT` and `DELETE /v1/credentials/models/anthropic`. Never the key itself.
nonisolated struct ModelCredentialStatus: Hashable, Sendable, Codable {
    let provider: String
    let source: Open<ModelCredentialSource>
    let configured: Bool
}

/// `PUT /v1/credentials/models/anthropic`.
nonisolated struct SetModelCredentialRequest: Hashable, Sendable, Encodable {
    var key: String
}

/// `GET /v1/auth/token` and `POST /v1/auth/exchange`: the token the app sends as `Authorization: Bearer <token>`.
nonisolated struct AuthToken: Hashable, Sendable, Codable {
    let token: String
}

/// `GET /v1/auth/login` for the app (RFC 8252 with PKCE). The redirect is `AppConfig.signInRedirect`, the only one
/// the server accepts.
nonisolated struct AppSignInQuery: Hashable, Sendable {
    var redirectURI: String
    /// base64url of the SHA-256 of the verifier, unpadded (43 characters).
    var codeChallenge: String

    var queryItems: [URLQueryItem] {
        [
            URLQueryItem(name: "redirect_uri", value: redirectURI),
            URLQueryItem(name: "code_challenge", value: codeChallenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
    }
}

/// `POST /v1/auth/exchange`: the code from the redirect and the verifier it was made from.
nonisolated struct ExchangeSignInCodeRequest: Hashable, Sendable, Encodable {
    var code: String
    /// 43 to 128 characters of `A-Z a-z 0-9 . _ ~ -`.
    var codeVerifier: String
}

nonisolated enum SignInLimits {
    /// `SIGN_IN_CODE_TTL_SECONDS`: a code is good for one exchange within this many seconds.
    static let codeTTLSeconds = 60
}

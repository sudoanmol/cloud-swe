import CryptoKit
import Foundation

/// A PKCE pair (RFC 7636): a random verifier the app keeps, and its S256 challenge, which goes in the sign-in URL.
/// Both are base64url without padding.
nonisolated struct PKCE: Hashable, Sendable {
    let verifier: String

    var challenge: String { Self.challenge(for: verifier) }

    init(verifier: String) { self.verifier = verifier }

    /// 32 random bytes, which make a 43-character verifier.
    static func random() -> PKCE {
        var generator = SystemRandomNumberGenerator()
        let bytes = (0..<32).map { _ in UInt8.random(in: .min ... .max, using: &generator) }
        return PKCE(verifier: base64URL(Data(bytes)))
    }

    static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacing("+", with: "-")
            .replacing("/", with: "_")
            .replacing("=", with: "")
    }
}

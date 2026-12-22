import Foundation
import Observation

/// Why a sign-in failed, apart from the exchange's `ServiceError` and the person closing the sheet.
nonisolated enum SignInError: Error, Hashable, Sendable {
    /// The sign-in sheet couldn't open, or failed for a reason other than being closed.
    case sheetFailed
    /// The sheet came back to an address that isn't the sign-in redirect with a code.
    case unexpectedRedirect
    /// The token couldn't be saved in the Keychain.
    case notSaved
}

/// Sign-in through GitHub (RFC 8252 with PKCE): the server's login page in the system sheet, a one-time code back on
/// `AppConfig.signInRedirect`, and the code with its verifier traded for the token, which goes in the Keychain.
@Observable
final class SignIn: Authenticating {
    private(set) var isSignedIn: Bool
    /// The server refused the stored token (401), so the app signed out by itself. Cleared by the next sign-in.
    private(set) var wasRefused = false

    @ObservationIgnored let server: URL
    @ObservationIgnored private let session: URLSession
    @ObservationIgnored private let tokens: any TokenStore
    @ObservationIgnored private let web: any WebAuthenticating

    init(
        server: URL = AppConfig.defaultServer,
        session: URLSession = .shared,
        tokens: any TokenStore = KeychainTokenStore(),
        web: any WebAuthenticating = SystemWebAuthentication()
    ) {
        self.server = server
        self.session = session
        self.tokens = tokens
        self.web = web
        isSignedIn = tokens.token() != nil
    }

    /// The client for every route. It reads the stored token on each call, and signs out when the server refuses it.
    var client: APIClient {
        let tokens = tokens
        return APIClient(
            baseURL: server, session: session, token: { tokens.token() },
            tokenRefused: { [weak self] refused in await self?.tokenRefused(refused) })
    }

    /// Throws `CancellationError` when the person closes the sheet, `ServiceError` when the exchange fails (a code
    /// older than a minute is `invalid_sign_in_code`), or `SignInError`.
    func signIn() async throws {
        let pkce = PKCE.random()
        let query = AppSignInQuery(redirectURI: AppConfig.signInRedirect.absoluteString, codeChallenge: pkce.challenge)
        let login = APIClient.url(base: server, path: ["v1", "auth", "login"], query: query.queryItems)
        let callback = try await web.authenticate(at: login, callbackScheme: AppConfig.signInScheme)
        let code = try Self.code(from: callback)
        let exchange = APIClient(baseURL: server, session: session, token: { nil })
        let token = try await exchange.exchangeSignInCode(ExchangeSignInCodeRequest(code: code, codeVerifier: pkce.verifier))
        do {
            try tokens.save(token.token)
        } catch {
            throw SignInError.notSaved
        }
        wasRefused = false
        isSignedIn = true
    }

    /// Forgets the token here at once, and asks the server to refuse it from now on. Without an answer it runs out by
    /// itself, 30 days after its last use.
    func signOut() {
        guard let ended = tokens.token() else { return forgetToken() }
        forgetToken()
        let client = APIClient(baseURL: server, session: session, token: { ended })
        Task { try? await client.endSignIn() }
    }

    private func forgetToken() {
        tokens.delete()
        isSignedIn = false
    }

    /// The code from the redirect the server sends, `com.anmolhurkat.cloudswe:/sign-in?code=<code>`. Anything else is
    /// refused: the PKCE verifier, not the redirect, proves the code is this app's.
    nonisolated static func code(from callback: URL) throws(SignInError) -> String {
        let expected = AppConfig.signInRedirect
        guard let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
            parts.scheme?.lowercased() == expected.scheme, parts.host == nil, parts.path == expected.path,
            let code = parts.queryItems?.first(where: { $0.name == "code" })?.value, !code.isEmpty
        else { throw .unexpectedRedirect }
        return code
    }

    /// A 401 signs out only when the refused token is still the stored one, so a late answer to a request made
    /// before a new sign-in doesn't undo it.
    private func tokenRefused(_ refused: String) {
        guard tokens.token() == refused else { return }
        wasRefused = true
        forgetToken()
    }
}

import Foundation
import Synchronization
import Testing

@testable import CloudSWE

struct PKCETests {
    @Test func matchesTheRFC7636Example() {
        // RFC 7636, appendix B.
        let pkce = PKCE(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        #expect(pkce.challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    @Test func aRandomVerifierIsWhatTheServerAccepts() {
        let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let pkce = PKCE.random()
        #expect(pkce.verifier.count == 43)
        #expect(pkce.verifier.allSatisfy(allowed.contains))
        #expect(pkce.challenge.count == 43)
        #expect(pkce.challenge.allSatisfy(allowed.contains))
        #expect(PKCE.random() != pkce)
    }
}

struct TokenStoreTests {
    @Test func theKeychainStoreSavesReplacesAndDeletes() throws {
        let store = KeychainTokenStore(service: "com.anmolhurkat.CloudSWETests.\(UUID())")
        defer { store.delete() }
        #expect(store.token() == nil)
        try store.save("one")
        try store.save("two")
        #expect(store.token() == "two")
        store.delete()
        #expect(store.token() == nil)
    }

    @Test func theTokenStaysOnThisPhoneAndReadsAfterTheFirstUnlock() throws {
        let store = KeychainTokenStore(service: "com.anmolhurkat.CloudSWETests.\(UUID())")
        defer { store.delete() }
        for token in ["added", "updated"] {
            try store.save(token)
            let query: [CFString: Any] = [
                kSecClass: kSecClassGenericPassword, kSecAttrService: store.service, kSecReturnAttributes: true,
            ]
            var found: CFTypeRef?
            #expect(SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess)
            let attributes = try #require(found as? [CFString: Any])
            #expect(attributes[kSecAttrAccessible] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        }
    }

    @Test func theKeychainStoreReadsTheKeychainOnceWhenMade() throws {
        let service = "com.anmolhurkat.CloudSWETests.\(UUID())"
        try KeychainTokenStore(service: service).save("kept")
        let store = KeychainTokenStore(service: service)
        defer { store.delete() }
        #expect(store.token() == "kept")
        // Removed behind its back: a store that read the Keychain on every call would now find nothing.
        KeychainTokenStore(service: service).delete()
        #expect(store.token() == "kept")
    }
}

/// A token held in memory.
private nonisolated final class InMemoryTokenStore: TokenStore {
    private let stored: Mutex<String?>

    init(token: String? = nil) { stored = Mutex(token) }

    func token() -> String? { stored.withLock { $0 } }
    func save(_ token: String) { stored.withLock { $0 = token } }
    func delete() { stored.withLock { $0 = nil } }
}

private nonisolated struct FailingTokenStore: TokenStore {
    func token() -> String? { nil }
    func save(_ token: String) throws { throw SignInError.notSaved }
    func delete() {}
}

/// The sign-in sheet, answered by the test.
final class FakeWebAuthentication: WebAuthenticating {
    private(set) var opened: [(url: URL, scheme: String)] = []
    private let answer: () throws -> URL

    init(answer: @escaping () throws -> URL = { URL(string: "com.anmolhurkat.cloudswe:/sign-in?code=one-time")! }) {
        self.answer = answer
    }

    func authenticate(at url: URL, callbackScheme: String) async throws -> URL {
        opened.append((url, callbackScheme))
        return try answer()
    }
}

extension StubServer {
    @MainActor
    fileprivate func signIn(
        tokens: any TokenStore = InMemoryTokenStore(), web: FakeWebAuthentication = FakeWebAuthentication()
    ) -> SignIn {
        SignIn(server: baseURL, session: session, tokens: tokens, web: web)
    }
}

struct SignInTests {
    /// The query items of the sign-in URL the sheet opened.
    private func query(of url: URL) -> [String: String] {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    @Test func signsInWithPKCEAndStoresTheToken() async throws {
        let server = StubServer(always: try .fixture("AuthToken.json"))
        let web = FakeWebAuthentication()
        let tokens = InMemoryTokenStore()
        let signIn = server.signIn(tokens: tokens, web: web)
        #expect(!signIn.isSignedIn)

        try await signIn.signIn()

        #expect(signIn.isSignedIn)
        #expect(tokens.token() == "bearer-token-from-sign-in")
        let opened = try #require(web.opened.only)
        #expect(opened.scheme == "com.anmolhurkat.cloudswe")
        #expect(opened.url.host() == server.host)
        #expect(opened.url.path() == "/v1/auth/login")
        let login = query(of: opened.url)
        #expect(login["redirect_uri"] == "com.anmolhurkat.cloudswe:/sign-in")
        #expect(login["code_challenge_method"] == "S256")

        let exchange = try #require(server.requests.only)
        #expect(exchange.method == "POST")
        #expect(exchange.target == "/v1/auth/exchange")
        #expect(exchange.header("Authorization") == nil)
        struct Body: Decodable { let code: String, codeVerifier: String }
        let body = try JSONDecoder().decode(Body.self, from: #require(exchange.body))
        #expect(body.code == "one-time")
        #expect(PKCE(verifier: body.codeVerifier).challenge == login["code_challenge"])
    }

    @Test func closingTheSheetCancelsAndChangesNothing() async throws {
        let server = StubServer(always: try .fixture("AuthToken.json"))
        let web = FakeWebAuthentication { throw CancellationError() }
        let signIn = server.signIn(web: web)
        await #expect(throws: CancellationError.self) { try await signIn.signIn() }
        #expect(!signIn.isSignedIn)
        #expect(server.requests.isEmpty)
    }

    @Test(arguments: [
        "com.anmolhurkat.cloudswe:/sign-in",
        "com.anmolhurkat.cloudswe:/sign-in?code=",
        "com.anmolhurkat.cloudswe:/elsewhere?code=abc",
        "com.anmolhurkat.cloudswe://evil.example/sign-in?code=abc",
        "https://example.com/sign-in?code=abc",
    ])
    func refusesARedirectThatIsntTheSignInOne(_ redirect: String) async throws {
        let server = StubServer(always: try .fixture("AuthToken.json"))
        let web = FakeWebAuthentication { URL(string: redirect)! }
        let signIn = server.signIn(web: web)
        await #expect(throws: SignInError.unexpectedRedirect) { try await signIn.signIn() }
        #expect(server.requests.isEmpty)
    }

    @Test func aRefusedCodeStaysSignedOut() async throws {
        let server = StubServer(always: .apiError("invalid_sign_in_code", status: 400))
        let web = FakeWebAuthentication { URL(string: "com.anmolhurkat.cloudswe:/sign-in?code=stale")! }
        let tokens = InMemoryTokenStore()
        let signIn = server.signIn(tokens: tokens, web: web)
        await #expect(throws: ServiceError.api(code: .known(.invalidSignInCode), message: "Plain words.", status: 400)) {
            try await signIn.signIn()
        }
        #expect(!signIn.isSignedIn)
        #expect(tokens.token() == nil)
    }

    @Test func aKeychainSaveFailureThrowsNotSavedAndStaysSignedOut() async throws {
        let server = StubServer(always: try .fixture("AuthToken.json"))
        let signIn = server.signIn(tokens: FailingTokenStore())

        await #expect(throws: SignInError.notSaved) { try await signIn.signIn() }
        #expect(!signIn.isSignedIn)
    }

    @Test(.timeLimit(.minutes(1)))
    func startsSignedInWithAStoredTokenAndSignsOutHereAndOnTheServer() async throws {
        let server = StubServer(always: .empty(status: 204))
        let tokens = InMemoryTokenStore(token: "kept")
        let signIn = server.signIn(tokens: tokens)
        #expect(signIn.isSignedIn)
        signIn.signOut()
        #expect(!signIn.isSignedIn)
        #expect(!signIn.wasRefused)
        #expect(tokens.token() == nil)

        try await waitUntil { !server.requests.isEmpty }
        let request = try #require(server.requests.only)
        #expect(request.method == "POST")
        #expect(request.target == "/v1/auth/sign-out")
        #expect(request.header("Authorization") == "Bearer kept")
    }

    @Test func theClientSendsTheStoredTokenAndA401SignsOut() async throws {
        let server = StubServer(always: .apiError("unauthorized", status: 401))
        let tokens = InMemoryTokenStore(token: "kept")
        let signIn = server.signIn(tokens: tokens)

        await #expect(throws: ServiceError.signedOut) { try await signIn.client.session(SessionID("s1")) }

        #expect(server.requests.only?.header("Authorization") == "Bearer kept")
        #expect(!signIn.isSignedIn)
        #expect(tokens.token() == nil)
    }

    @Test func aLate401ForAnOldTokenKeepsANewSignIn() async throws {
        let server = StubServer(always: .apiError("unauthorized", status: 401))
        let tokens = InMemoryTokenStore(token: "old")
        let signIn = server.signIn(tokens: tokens)
        let client = APIClient(
            baseURL: server.baseURL, session: server.session, token: { "old" },
            tokenRefused: { refused in await signIn.client.tokenRefused(refused) })
        tokens.save("new")

        await #expect(throws: ServiceError.signedOut) { try await client.session(SessionID("s1")) }

        #expect(signIn.isSignedIn)
        #expect(tokens.token() == "new")
    }
}

struct SignInRefusalTests {
    @Test func aRefusedTokenSignsOutOnceWithNoFurtherRequests() async throws {
        let server = StubServer(always: .apiError("unauthorized", status: 401))
        let tokens = InMemoryTokenStore(token: "kept")
        let signIn = server.signIn(tokens: tokens)
        let client = signIn.client
        #expect(!signIn.wasRefused)

        await #expect(throws: ServiceError.signedOut) { try await client.session(SessionID("s1")) }
        #expect(signIn.wasRefused)
        #expect(!signIn.isSignedIn)

        // Everything the app still has in flight now fails at once, without asking the server again.
        for _ in 0..<5 {
            await #expect(throws: ServiceError.signedOut) { try await client.session(SessionID("s1")) }
        }
        #expect(server.requests.count == 1)
    }

    @Test func aNewSignInClearsTheRefusal() async throws {
        let exchanged = try StubReply.fixture("AuthToken.json")
        let server = StubServer { $0.method == "POST" ? exchanged : .apiError("unauthorized", status: 401) }
        let signIn = server.signIn(tokens: InMemoryTokenStore(token: "kept"))
        _ = try? await signIn.client.session(SessionID("s1"))
        #expect(signIn.wasRefused)

        try await signIn.signIn()

        #expect(!signIn.wasRefused)
        #expect(signIn.isSignedIn)
    }
}

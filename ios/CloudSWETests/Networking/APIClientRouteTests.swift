import Foundation
import Testing

@testable import CloudSWE

/// One route: what the client must send, what the stub answers, and whether the client read the answer back.
nonisolated struct RouteCase: Sendable, CustomTestStringConvertible {
    enum Body: Sendable {
        case none
        /// JSON compared as a value, with `Content-Type: application/json`.
        case json(String)
        case bytes(Data, contentType: String)
    }

    enum Reply: Sendable {
        case fixture(String, status: Int = 200)
        case json(String)
        case empty(status: Int)
        case bytes(Data, contentType: String)
    }

    let name: String
    let method: String
    let target: String
    var body = Body.none
    let reply: Reply
    var authorized = true
    /// Makes the call and says whether its result equals the fixture.
    let call: @Sendable (APIClient) async throws -> Bool

    var testDescription: String { name }
}

nonisolated private let sid = SessionID("s1")
nonisolated private let conversation = ConversationRef(session: sid, conversation: ConversationID("1"))
nonisolated private let operationID = OperationID("2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a")
nonisolated private let runID = RunID("3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b")
nonisolated private let image = Data([0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF])
nonisolated private let routes = "/v1/sessions/s1"
nonisolated private let conv = "/v1/sessions/s1/conversations/1"

nonisolated private let routeCases: [RouteCase] = [
    // Sessions
    RouteCase(
        name: "create a session", method: "POST", target: "/v1/sessions",
        body: .json(#"{ "operationId": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "environment": "dev" }"#),
        reply: .fixture("CreateSessionResponse.json", status: 201)
    ) { try await $0.createSession(CreateSessionRequest(operationId: operationID, environment: "dev")) == fixture("CreateSessionResponse.json") },
    RouteCase(
        name: "list sessions", method: "GET", target: "/v1/sessions?cursor=c1&limit=20&archived=true",
        reply: .fixture("ListSessionsResponse.json")
    ) { try await $0.sessions(ListSessionsQuery(cursor: Cursor("c1"), limit: 20, archived: true)) == fixture("ListSessionsResponse.json") },
    RouteCase(
        name: "search sessions", method: "GET", target: "/v1/sessions/search?query=c%2B%2B%20a%3Db%26c&limit=5",
        reply: .fixture("SearchSessionsResponse.json")
    ) { try await $0.searchSessions(SearchSessionsQuery(query: "c++ a=b&c", limit: 5)) == fixture("SearchSessionsResponse.json") },
    RouteCase(name: "get a session", method: "GET", target: "/v1/sessions/s1", reply: .fixture("Session.json")) {
        try await $0.session(sid) == fixture("Session.json")
    },
    RouteCase(
        name: "rename a session", method: "PATCH", target: "/v1/sessions/s1",
        body: .json(#"{ "title": "Fix it", "model": { "provider": "anthropic", "id": "claude-opus-5-5", "effort": "medium" } }"#),
        reply: .fixture("Session.json")
    ) {
        let change = UpdateSessionRequest(title: "Fix it", model: ModelChoice(id: .opus, effort: .medium))
        return try await $0.updateSession(sid, change) == fixture("Session.json")
    },
    RouteCase(name: "archive", method: "POST", target: "/v1/sessions/s1/archive", reply: .fixture("Session.json")) {
        try await $0.archiveSession(sid) == fixture("Session.json")
    },
    RouteCase(name: "unarchive", method: "POST", target: "/v1/sessions/s1/unarchive", reply: .fixture("Session.json")) {
        try await $0.unarchiveSession(sid) == fixture("Session.json")
    },
    RouteCase(
        name: "look up a message operation", method: "GET",
        target: "/v1/sessions/s1/operations/2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", reply: .fixture("OperationReceipt.json")
    ) { try await $0.operation(operationID, in: sid) == .message(fixture("OperationReceipt.json")) },
    RouteCase(
        name: "look up a cancel operation", method: "GET",
        target: "/v1/sessions/s1/operations/2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", reply: .fixture("CancelRunResponse.json")
    ) { try await $0.operation(operationID, in: sid) == .cancel(fixture("CancelRunResponse.json")) },

    // One conversation
    RouteCase(
        name: "send a message", method: "POST", target: "\(conv)/messages",
        body: .json(#"{ "operationId": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "mode": "steer", "text": "Use pnpm", "attachments": ["a1"] }"#),
        reply: .fixture("OperationReceipt.json", status: 202)
    ) {
        let message = SubmitMessageRequest(operationId: operationID, mode: .steer, text: "Use pnpm", attachments: [AttachmentID("a1")])
        return try await $0.submitMessage(message, to: conversation) == fixture("OperationReceipt.json")
    },
    RouteCase(
        name: "cancel a run", method: "POST", target: "\(conv)/cancel",
        body: .json(#"{ "operationId": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "runId": "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b" }"#),
        reply: .fixture("CancelRunResponse.json", status: 202)
    ) {
        try await $0.cancelRun(CancelRunRequest(operationId: operationID, runId: runID), in: conversation)
            == fixture("CancelRunResponse.json")
    },
    RouteCase(
        name: "compact", method: "POST", target: "\(conv)/compact", body: .json("{}"), reply: .empty(status: 202)
    ) {
        try await $0.compact(CompactRequest(), in: conversation)
        return true
    },
    RouteCase(
        name: "rewind", method: "POST", target: "\(conv)/rewind",
        body: .json(#"{ "operationId": "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", "before": "e9" }"#),
        reply: .fixture("RewindReceipt.json")
    ) {
        try await $0.rewind(RewindRequest(operationId: operationID, before: EntryID("e9")), in: conversation)
            == fixture("RewindReceipt.json")
    },
    RouteCase(name: "snapshot", method: "GET", target: "\(conv)/snapshot", reply: .fixture("Snapshot.json")) {
        try await $0.snapshot(of: conversation) == fixture("Snapshot.json")
    },
    RouteCase(
        name: "history", method: "GET", target: "\(conv)/history?cursor=old%2Bpage&limit=10",
        reply: .fixture("HistoryResponse.json")
    ) {
        try await $0.history(of: conversation, PageQuery(cursor: Cursor("old+page"), limit: 10)) == fixture("HistoryResponse.json")
    },

    // Requests from the agent
    RouteCase(
        name: "answer a question", method: "POST", target: "\(routes)/questions/q1", body: .json(#"{ "decline": true }"#),
        reply: .fixture("Question.declined.json")
    ) { try await $0.answerQuestion(QuestionID("q1"), in: sid, .decline) == fixture("Question.declined.json") },
    RouteCase(
        name: "answer a secret request", method: "POST", target: "\(routes)/secret-requests/r1",
        body: .json(#"{ "value": "sk-1", "hosts": ["api.example.com"] }"#), reply: .fixture("SecretRequest.json")
    ) {
        try await $0.answerSecretRequest(SecretRequestID("r1"), in: sid, .provide(value: "sk-1", hosts: ["api.example.com"]))
            == fixture("SecretRequest.json")
    },

    // Background commands
    RouteCase(
        name: "background output", method: "GET", target: "\(routes)/background-commands/b%201/output?offset=12",
        reply: .fixture("BackgroundOutput.json")
    ) {
        try await $0.backgroundOutput(of: BackgroundCommandID("b 1"), in: sid, BackgroundOutputQuery(offset: 12))
            == fixture("BackgroundOutput.json")
    },
    RouteCase(
        name: "stop a background command", method: "POST", target: "\(routes)/background-commands/b1/stop",
        reply: .fixture("BackgroundCommand.running.json")
    ) { try await $0.stopBackgroundCommand(BackgroundCommandID("b1"), in: sid) == fixture("BackgroundCommand.running.json") },

    // Files and changes
    RouteCase(name: "list the root", method: "GET", target: "\(routes)/files", reply: .fixture("DirectoryListing.json")) {
        try await $0.files(in: sid, FilePathQuery()) == fixture("DirectoryListing.json")
    },
    RouteCase(
        name: "list a folder", method: "GET", target: "\(routes)/files?path=src%2Fmy%20app", reply: .fixture("DirectoryListing.json")
    ) { try await $0.files(in: sid, FilePathQuery(path: "src/my app")) == fixture("DirectoryListing.json") },
    RouteCase(
        name: "search files", method: "GET", target: "\(routes)/files/search?query=theme", reply: .fixture("FileSearchResult.json")
    ) { try await $0.searchFiles(in: sid, FileSearchQuery(query: "theme")) == fixture("FileSearchResult.json") },
    RouteCase(
        name: "file content", method: "GET", target: "\(routes)/files/content?path=README.md", reply: .fixture("FileContent.text.json")
    ) { try await $0.fileContent(in: sid, FilePathQuery(path: "README.md")) == fixture("FileContent.text.json") },
    RouteCase(
        name: "changes", method: "GET", target: "\(routes)/changes?repo=web&scope=commit&commit=abc123&patches=false",
        reply: .fixture("Changes.json")
    ) {
        try await $0.changes(in: sid, ChangesQuery(repo: "web", scope: .commit(sha: "abc123"), patches: false))
            == fixture("Changes.json")
    },
    RouteCase(name: "refs", method: "GET", target: "\(routes)/changes/refs?repo=web", reply: .fixture("GitRefs.json")) {
        try await $0.gitRefs(in: sid, RefsQuery(repo: "web")) == fixture("GitRefs.json")
    },

    // Images
    RouteCase(
        name: "upload a model copy", method: "PUT", target: "\(routes)/attachments/a1",
        body: .bytes(image, contentType: "image/png"), reply: .fixture("Attachment.json", status: 201)
    ) {
        try await $0.uploadAttachment(AttachmentID("a1"), in: sid, data: image, mediaType: .png, original: false)
            == fixture("Attachment.json")
    },
    RouteCase(
        name: "upload an original", method: "PUT", target: "\(routes)/attachments/a1/original",
        body: .bytes(image, contentType: "image/webp"), reply: .fixture("Attachment.json")
    ) {
        try await $0.uploadAttachment(AttachmentID("a1"), in: sid, data: image, mediaType: .webp, original: true)
            == fixture("Attachment.json")
    },
    RouteCase(
        name: "fetch an image", method: "GET", target: "\(routes)/attachments/a1",
        reply: .bytes(image, contentType: "image/jpeg")
    ) {
        try await $0.attachment(AttachmentID("a1"), in: sid, original: false) == AttachmentBytes(data: image, mediaType: "image/jpeg")
    },
    RouteCase(
        name: "fetch an original", method: "GET", target: "\(routes)/attachments/a1/original",
        reply: .bytes(image, contentType: "image/gif")
    ) {
        try await $0.attachment(AttachmentID("a1"), in: sid, original: true) == AttachmentBytes(data: image, mediaType: "image/gif")
    },

    // Environments
    RouteCase(name: "list environments", method: "GET", target: "/v1/environments", reply: .fixture("ListEnvironmentsResponse.json")) {
        try await $0.environments() == fixture("ListEnvironmentsResponse.json")
    },
    RouteCase(
        name: "create an environment", method: "PUT", target: "/v1/environments/dev", body: .json("{}"),
        reply: .fixture("EnvironmentView.json")
    ) { try await $0.putEnvironment("dev") == fixture("EnvironmentView.json") },
    RouteCase(name: "delete an environment", method: "DELETE", target: "/v1/environments/dev", reply: .empty(status: 204)) {
        try await $0.deleteEnvironment("dev")
        return true
    },
    RouteCase(
        name: "set a variable", method: "PUT", target: "/v1/environments/dev/variables/A%2FB%20C%2B%25",
        body: .json(#"{ "value": "1" }"#), reply: .fixture("EnvironmentView.json")
    ) { try await $0.setVariable("A/B C+%", in: "dev", SetVariableRequest(value: "1")) == fixture("EnvironmentView.json") },
    RouteCase(
        name: "delete a variable", method: "DELETE", target: "/v1/environments/dev/variables/TOKEN",
        reply: .fixture("EnvironmentView.json")
    ) { try await $0.deleteVariable("TOKEN", in: "dev") == fixture("EnvironmentView.json") },
    RouteCase(
        name: "set a network secret", method: "PUT", target: "/v1/environments/dev/network-secrets/STRIPE",
        body: .json(#"{ "value": "sk", "hosts": ["api.stripe.com"], "header": "Authorization" }"#),
        reply: .fixture("EnvironmentView.json")
    ) {
        try await $0.setNetworkSecret("STRIPE", in: "dev", SetNetworkSecretRequest(value: "sk", hosts: ["api.stripe.com"]))
            == fixture("EnvironmentView.json")
    },
    RouteCase(
        name: "delete a network secret", method: "DELETE", target: "/v1/environments/dev/network-secrets/STRIPE",
        reply: .fixture("EnvironmentView.json")
    ) { try await $0.deleteNetworkSecret("STRIPE", in: "dev") == fixture("EnvironmentView.json") },

    // The account and its repositories
    RouteCase(
        name: "the account", method: "GET", target: "/v1/account", reply: .json(AccountTests.account)
    ) { try await $0.account().github == decode(AccountResponse.self, AccountTests.account).github },
    RouteCase(
        name: "the repositories", method: "GET", target: "/v1/repositories", reply: .json(AccountTests.repositories)
    ) { try await $0.repositories() == decode(ListRepositoriesResponse.self, AccountTests.repositories) },

    // The model key
    RouteCase(
        name: "model key status", method: "GET", target: "/v1/credentials/models/anthropic",
        reply: .fixture("ModelCredentialStatus.client.json")
    ) { try await $0.modelCredential(.anthropic) == fixture("ModelCredentialStatus.client.json") },
    RouteCase(
        name: "save the model key", method: "PUT", target: "/v1/credentials/models/anthropic",
        body: .json(#"{ "key": "sk-ant" }"#), reply: .fixture("ModelCredentialStatus.client.json")
    ) {
        try await $0.setModelCredential(.anthropic, SetModelCredentialRequest(key: "sk-ant"))
            == fixture("ModelCredentialStatus.client.json")
    },
    RouteCase(
        name: "delete the model key", method: "DELETE", target: "/v1/credentials/models/anthropic",
        reply: .fixture("ModelCredentialStatus.disabled.json")
    ) { try await $0.deleteModelCredential(.anthropic) == fixture("ModelCredentialStatus.disabled.json") },

    // Sign-in
    RouteCase(
        name: "exchange a sign-in code", method: "POST", target: "/v1/auth/exchange",
        body: .json(#"{ "code": "c0de", "codeVerifier": "v3rifier" }"#), reply: .fixture("AuthToken.json"), authorized: false
    ) {
        try await $0.exchangeSignInCode(ExchangeSignInCodeRequest(code: "c0de", codeVerifier: "v3rifier")) == fixture("AuthToken.json")
    },
]

struct APIClientRouteTests {
    @Test(arguments: routeCases)
    func route(_ route: RouteCase) async throws {
        let reply: StubReply = switch route.reply {
        case .fixture(let name, let status): try .fixture(name, status: status)
        case .json(let text): .json(text)
        case .empty(let status): .empty(status: status)
        case .bytes(let data, let contentType): StubReply(headers: ["Content-Type": contentType], chunks: [data])
        }
        let server = StubServer(always: reply)

        #expect(try await route.call(server.client()))

        let request = try #require(server.requests.only)
        #expect(request.method == route.method)
        #expect(request.target == route.target)
        #expect(request.header("Authorization") == (route.authorized ? "Bearer test-token" : nil))
        switch route.body {
        case .none:
            #expect(request.body.isEmptyOrNil)
            #expect(request.header("Content-Type") == nil)
        case .json(let expected):
            #expect(request.header("Content-Type") == "application/json")
            #expect(try json(String(decoding: #require(request.body), as: UTF8.self)) == json(expected))
        case .bytes(let data, let contentType):
            #expect(request.header("Content-Type") == contentType)
            #expect(request.body == data)
        }
    }

    @Test func aServerURLWithAPathKeepsIt() {
        let url = APIClient.url(base: URL(string: "https://example.com/api/")!, path: ["v1", "sessions"])
        #expect(url.absoluteString == "https://example.com/api/v1/sessions")
    }
}

nonisolated extension Array {
    /// The single element, or nil when there are none or several.
    var only: Element? { count == 1 ? first : nil }
}

nonisolated extension Optional where Wrapped == Data {
    var isEmptyOrNil: Bool { self?.isEmpty ?? true }
}

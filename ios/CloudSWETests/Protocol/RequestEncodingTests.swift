import Foundation
import Testing

@testable import CloudSWE

/// Each request body encodes to exactly what its strict zod schema accepts: no extra keys, and an optional field left
/// out is omitted, never null.
struct RequestEncodingTests {
    private let operation = OperationID("2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a")
    private let run = RunID("3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b")
    private let attachment = AttachmentID("4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f6a7b8c")

    private func expect(_ value: some Encodable, _ expected: String, sourceLocation: SourceLocation = #_sourceLocation) throws {
        #expect(try encodedJSON(value) == json(expected), sourceLocation: sourceLocation)
    }

    @Test func createSession() throws {
        try expect(CreateSessionRequest(operationId: operation), #"{ "operationId": "\#(operation)" }"#)
        let full = CreateSessionRequest(
            operationId: operation, template: "cloud-swe", environment: "dev",
            repo: InitialRepo(url: "https://github.com/octo/hello", branch: "main"),
            model: ModelChoice(id: .opus, effort: .medium))
        try expect(full, #"""
            { "operationId": "\#(operation)", "template": "cloud-swe", "environment": "dev",
              "repo": { "url": "https://github.com/octo/hello", "branch": "main" },
              "model": { "provider": "anthropic", "id": "claude-opus-5-5", "effort": "medium" } }
            """#)
        let noBranch = CreateSessionRequest(operationId: operation, repo: InitialRepo(url: "https://github.com/octo/hello"))
        try expect(noBranch, #"{ "operationId": "\#(operation)", "repo": { "url": "https://github.com/octo/hello" } }"#)
    }

    @Test func updateSession() throws {
        try expect(UpdateSessionRequest(title: "Fix login"), #"{ "title": "Fix login" }"#)
        try expect(
            UpdateSessionRequest(model: ModelChoice(id: .haiku)),
            #"{ "model": { "provider": "anthropic", "id": "claude-haiku-5-5" } }"#)
        try expect(
            UpdateSessionRequest(title: "T", model: ModelChoice(id: .sonnet, effort: .xhigh)),
            #"{ "title": "T", "model": { "provider": "anthropic", "id": "claude-sonnet-5-5", "effort": "xhigh" } }"#)
    }

    @Test func submitMessage() throws {
        try expect(
            SubmitMessageRequest(operationId: operation, mode: .steer, text: "Run lint"),
            #"{ "operationId": "\#(operation)", "mode": "steer", "text": "Run lint" }"#)
        try expect(
            SubmitMessageRequest(operationId: operation, mode: .reject, text: "Look", attachments: [attachment]),
            #"{ "operationId": "\#(operation)", "mode": "reject", "text": "Look", "attachments": ["\#(attachment)"] }"#)
    }

    @Test func runControls() throws {
        try expect(CancelRunRequest(operationId: operation, runId: run), #"{ "operationId": "\#(operation)", "runId": "\#(run)" }"#)
        try expect(CompactRequest(), "{}")
        try expect(CompactRequest(instructions: "Keep the plan"), #"{ "instructions": "Keep the plan" }"#)
        try expect(RewindRequest(operationId: operation, before: EntryID("12")), #"{ "operationId": "\#(operation)", "before": "12" }"#)
    }

    @Test func answerQuestion() throws {
        let answers = AnswerQuestionRequest.answers([
            AnswerItem(questionIndex: 0, optionIndexes: [1]),
            AnswerItem(questionIndex: 1, text: "Both", notes: "Prefer Redis"),
        ])
        try expect(answers, #"""
            { "answers": [{ "questionIndex": 0, "optionIndexes": [1] },
                          { "questionIndex": 1, "optionIndexes": [], "text": "Both", "notes": "Prefer Redis" }] }
            """#)
        try expect(
            AnswerQuestionRequest.answers([AnswerItem(questionIndex: 0, optionIndexes: [0])], globalNote: "Thanks"),
            #"{ "answers": [{ "questionIndex": 0, "optionIndexes": [0] }], "globalNote": "Thanks" }"#)
        try expect(AnswerQuestionRequest.decline, #"{ "decline": true }"#)
    }

    @Test func answerSecretRequest() throws {
        try expect(
            AnswerSecretRequest.provide(value: "sk-test", hosts: ["api.openai.com"]),
            #"{ "value": "sk-test", "hosts": ["api.openai.com"] }"#)
        try expect(AnswerSecretRequest.decline, #"{ "decline": true }"#)
    }

    @Test func environments() throws {
        try expect(PutEnvironmentRequest(), "{}")
        try expect(SetVariableRequest(value: "postgres://localhost/dev"), #"{ "value": "postgres://localhost/dev" }"#)
        try expect(
            SetNetworkSecretRequest(value: "sk-test", hosts: ["api.openai.com"]),
            #"{ "value": "sk-test", "hosts": ["api.openai.com"], "header": "Authorization" }"#)
        try expect(
            SetNetworkSecretRequest(value: "k", hosts: ["a.example.com", "b.example.com"], header: "X-Api-Key"),
            #"{ "value": "k", "hosts": ["a.example.com", "b.example.com"], "header": "X-Api-Key" }"#)
    }

    @Test func credentialsAndSignIn() throws {
        try expect(SetModelCredentialRequest(key: "sk-ant-test"), #"{ "key": "sk-ant-test" }"#)
        let verifier = String(repeating: "v", count: 43)
        let code = String(repeating: "c", count: 43)
        try expect(
            ExchangeSignInCodeRequest(code: code, codeVerifier: verifier),
            #"{ "code": "\#(code)", "codeVerifier": "\#(verifier)" }"#)
    }
}

/// Query parameters as the server's query schemas read them; a default is left out.
struct QueryTests {
    private func pairs(_ items: [URLQueryItem]) -> [String] { items.map { "\($0.name)=\($0.value ?? "")" } }

    @Test func pages() {
        #expect(pairs(ListSessionsQuery().queryItems).isEmpty)
        #expect(pairs(ListSessionsQuery(cursor: Cursor("abc"), limit: 20, archived: true).queryItems)
            == ["cursor=abc", "limit=20", "archived=true"])
        #expect(pairs(PageQuery(cursor: Cursor("abc")).queryItems) == ["cursor=abc"])
        #expect(pairs(SearchSessionsQuery(query: "login bug", limit: 10).queryItems) == ["query=login bug", "limit=10"])
        #expect(pairs(EventsQuery().queryItems).isEmpty)
        #expect(pairs(EventsQuery(after: EntryID("41")).queryItems) == ["after=41"])
    }

    @Test func sandboxReads() {
        #expect(pairs(FilePathQuery().queryItems).isEmpty)
        #expect(pairs(FilePathQuery(path: "hello/src").queryItems) == ["path=hello/src"])
        #expect(pairs(FileSearchQuery(query: "login").queryItems) == ["query=login"])
        #expect(pairs(BackgroundOutputQuery(offset: 4096).queryItems) == ["offset=4096"])
        #expect(pairs(RefsQuery().queryItems).isEmpty)
        #expect(pairs(RefsQuery(repo: "hello").queryItems) == ["repo=hello"])
    }

    @Test func changes() {
        #expect(pairs(ChangesQuery().queryItems) == ["scope=branch"])
        #expect(pairs(ChangesQuery(scope: .branch(base: "origin/dev"), patches: false).queryItems)
            == ["scope=branch", "base=origin/dev", "patches=false"])
        #expect(pairs(ChangesQuery(repo: "hello", scope: .uncommitted).queryItems) == ["repo=hello", "scope=uncommitted"])
        #expect(pairs(ChangesQuery(scope: .commit(sha: "c0ffee5")).queryItems) == ["scope=commit", "commit=c0ffee5"])
    }

    @Test func appSignIn() {
        let challenge = String(repeating: "a", count: 43)
        #expect(pairs(AppSignInQuery(redirectURI: "com.anmolhurkat.cloudswe:/sign-in", codeChallenge: challenge).queryItems)
            == ["redirect_uri=com.anmolhurkat.cloudswe:/sign-in", "code_challenge=\(challenge)", "code_challenge_method=S256"])
    }
}

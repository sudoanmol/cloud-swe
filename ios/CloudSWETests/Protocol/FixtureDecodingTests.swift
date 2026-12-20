import Foundation
import Testing

@testable import CloudSWE

/// Every file in `protocol/fixtures/` decodes into its type, holds nothing the models read as unknown, and encodes
/// back to the same JSON.
struct FixtureDecodingTests {
    typealias Model = Codable & Equatable

    /// File name, without `.json`, to the type it decodes as. A fixture missing from here fails `everyFixtureHasAType`.
    static let types: [String: any Model.Type] = [
        "Account": AccountResponse.self,
        "ApiError": ApiError.self,
        "Attachment": Attachment.self,
        "AuthToken": AuthToken.self,
        "BackgroundCommand.exited": BackgroundCommand.self,
        "BackgroundCommand.lost": BackgroundCommand.self,
        "BackgroundCommand.running": BackgroundCommand.self,
        "BackgroundCommand.starting": BackgroundCommand.self,
        "BackgroundOutput": BackgroundOutput.self,
        "CancelRunResponse": CancelRunResponse.self,
        "Changes": Changes.self,
        "ContentBlock.image": ContentBlock.self,
        "ContentBlock.reasoning": ContentBlock.self,
        "ContentBlock.text": ContentBlock.self,
        "ContentBlock.tool_call": ContentBlock.self,
        "CreateSessionResponse": CreateSessionResponse.self,
        "DirectoryListing": DirectoryListing.self,
        "Entry.message": Entry.self,
        "Entry.native": Entry.self,
        "Entry.tool": Entry.self,
        "EnvironmentView": EnvironmentView.self,
        "FileContent.binary": FileContent.self,
        "FileContent.text": FileContent.self,
        "FileContent.too_large": FileContent.self,
        "FileSearchResult": FileSearchResult.self,
        "FollowUpOrigin.question_answer": FollowUpOrigin.self,
        "FollowUpOrigin.secret_outcome": FollowUpOrigin.self,
        "GitRefs": GitRefs.self,
        "HistoryResponse": HistoryResponse.self,
        "ListEnvironmentsResponse": ListEnvironmentsResponse.self,
        "ListRepositoriesResponse": ListRepositoriesResponse.self,
        "ListSessionsResponse": ListSessionsResponse.self,
        "ModelCredentialStatus.client": ModelCredentialStatus.self,
        "ModelCredentialStatus.disabled": ModelCredentialStatus.self,
        "ModelCredentialStatus.none": ModelCredentialStatus.self,
        "ModelCredentialStatus.worker": ModelCredentialStatus.self,
        "OperationReceipt": OperationReceipt.self,
        "Question.answered": Question.self,
        "Question.declined": Question.self,
        "Question.pending": Question.self,
        "RewindReceipt": RewindReceipt.self,
        "RunState.cancelled": RunState.self,
        "RunState.cancelling": RunState.self,
        "RunState.completed": RunState.self,
        "RunState.failed": RunState.self,
        "RunState.idle": RunState.self,
        "RunState.retrying": RunState.self,
        "RunState.running": RunState.self,
        "RunState.uncertain": RunState.self,
        "SearchSessionsResponse": SearchSessionsResponse.self,
        "SecretRequest.declined": SecretRequest.self,
        "SecretRequest.pending": SecretRequest.self,
        "SecretRequest.provided": SecretRequest.self,
        "Session": Session.self,
        "SessionEvent.entries": SessionEvent.self,
        "SessionEvent.live": SessionEvent.self,
        "SessionEvent.session": SessionEvent.self,
        "SessionEvent.snapshot": SessionEvent.self,
        "Snapshot": Snapshot.self,
        "ToolOutcome.failed": ToolOutcome.self,
        "ToolOutcome.interrupted": ToolOutcome.self,
        "ToolOutcome.pending": ToolOutcome.self,
        "ToolOutcome.running": ToolOutcome.self,
        "ToolOutcome.succeeded": ToolOutcome.self,
        "ToolOutcome.unavailable": ToolOutcome.self,
        "ToolOutcome.uncertain": ToolOutcome.self,
    ]

    nonisolated static var fixtureNames: [String] {
        ((try? Fixtures.names) ?? []).map { String($0.dropLast(".json".count)) }
    }

    @Test func everyFixtureHasAType() throws {
        let names = Self.fixtureNames
        try #require(!names.isEmpty, "No fixtures found at \(Fixtures.directory.path)")
        let missing = names.filter { Self.types[$0] == nil }
        #expect(missing.isEmpty, "Fixtures with no entry in FixtureDecodingTests.types: \(missing)")
    }

    @Test func everyTypeHasAFixture() {
        let stale = Set(Self.types.keys).subtracting(Self.fixtureNames).sorted()
        #expect(stale.isEmpty, "Entries in FixtureDecodingTests.types with no fixture: \(stale)")
    }

    @Test(arguments: fixtureNames)
    func decodes(_ name: String) throws {
        let type = try #require(Self.types[name], "No type for \(name).json")
        try check(type, name: name)
    }

    private func check<T: Model>(_ type: T.Type, name: String) throws {
        let data = try Fixtures.data(name + ".json")
        let value = try JSONDecoder.cloudSWE.decode(T.self, from: data)

        #expect(firstUnknown(in: value) == nil, "\(name) holds an unknown value at \(firstUnknown(in: value) ?? "")")

        let original = try JSONDecoder.cloudSWE.decode(JSONValue.self, from: data)
        #expect(try encodedJSON(value).withoutNulls == original.withoutNulls, "\(name) doesn't encode back the same")

        let again = try JSONDecoder.cloudSWE.decode(T.self, from: JSONEncoder.cloudSWE.encode(value))
        #expect(again == value)
    }

    /// The unknown check finds one, so its silence on the fixtures means something.
    @Test func unknownCheckFindsUnknowns() throws {
        let workspace = try decode(Workspace.self, #"{ "id": "w", "state": "hibernating" }"#)
        #expect(firstUnknown(in: workspace) == ".state.unknown")
        let run = try decode(RunState.self, #"{ "kind": "paused" }"#)
        #expect(firstUnknown(in: run) == ".unknown")
        #expect(firstUnknown(in: try decode(RunState.self, #"{ "kind": "idle" }"#)) == nil)
    }

    @Test func variantsDecodeAsTheirCase() throws {
        func load<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
            try JSONDecoder.cloudSWE.decode(type, from: Fixtures.data(name + ".json"))
        }

        guard case .message(let message) = try load(Entry.self, "Entry.message").body else {
            Issue.record("Entry.message")
            return
        }
        #expect(message.sent == .init(operationId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d", steered: true))

        guard case .failed(let failure) = try load(RunState.self, "RunState.failed") else {
            Issue.record("RunState.failed")
            return
        }
        #expect(failure.code == .known(.rateLimited))

        guard case .entries(let event) = try load(SessionEvent.self, "SessionEvent.entries") else {
            Issue.record("SessionEvent.entries")
            return
        }
        #expect(event.after == EntryID("4"))
        guard case .tool(let tool) = event.entries.first?.body else {
            Issue.record("Entry.tool")
            return
        }
        #expect(tool.outcome == .succeeded(output: "12 passed"))

        let content = try load(FileContent.self, "FileContent.too_large")
        #expect(content.kind == .tooLarge(limit: 1_048_576))

        let command = try load(BackgroundCommand.self, "BackgroundCommand.exited")
        guard case .exited(let exited) = command.state else {
            Issue.record("BackgroundCommand.exited")
            return
        }
        #expect(exited.termination == .known(.stopped) && exited.stoppedBy == .known(.user))

        let status = try load(ModelCredentialStatus.self, "ModelCredentialStatus.none")
        #expect(status.source == .known(.noKey) && !status.configured)

        let session = try load(Session.self, "Session")
        #expect(session.model.effort == .known(.high))
        #expect(session.createdAt == Timestamp.date(from: "2026-11-16T09:30:00Z"))
    }
}

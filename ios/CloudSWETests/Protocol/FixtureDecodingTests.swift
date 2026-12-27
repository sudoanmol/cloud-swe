import Foundation
import Testing

@testable import CloudSWE

/// Every file in `protocol/fixtures/` decodes into its type, and the models read every field and value in it.
struct FixtureDecodingTests {
    typealias Model = Decodable & Equatable

    /// What the server sends and no screen shows. Any other field the models don't read fails `decodes`.
    static let unread: Set<String> = [
        "acceptedAt", "action", "activeForm", "blockedBy", "committedAt", "contextWindow", "decidedAt",
        "defaultBranch", "oldPath", "outputBytes", "parentToolCallId", "pushedAt", "sessionId", "skippedBytes",
        "toolsTruncated", "updatedBy",
    ]

    /// File name, without `.json`, to the type it decodes as. A fixture missing from here fails `everyFixtureHasAType`.
    static let types: [String: any Model.Type] = [
        "Account": AccountResponse.self,
        "ApiError": ApiError.self,
        "ApiError.no_memory": ApiError.self,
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
        "Entry.compaction": Entry.self,
        "Entry.message": Entry.self,
        "Entry.notice": Entry.self,
        "Entry.tool": Entry.self,
        "EnvironmentView": EnvironmentView.self,
        "FileContent.binary": FileContent.self,
        "FileContent.text": FileContent.self,
        "FileContent.too_large": FileContent.self,
        "FileSearchResult": FileSearchResult.self,
        "GitRefs": GitRefs.self,
        "HistoryResponse": HistoryResponse.self,
        "ListEnvironmentsResponse": ListEnvironmentsResponse.self,
        "ListModelsResponse": ListModelsResponse.self,
        "ListRepositoriesResponse": ListRepositoriesResponse.self,
        "ListSessionsResponse": ListSessionsResponse.self,
        "MessageFrom.command": MessageFrom.self,
        "MessageFrom.message": MessageFrom.self,
        "MessageFrom.person": MessageFrom.self,
        "MessageFrom.question": MessageFrom.self,
        "MessageFrom.report": MessageFrom.self,
        "MessageFrom.secret_request": MessageFrom.self,
        "MessageFrom.task": MessageFrom.self,
        "ModelCredentialStatus.client": ModelCredentialStatus.self,
        "ModelCredentialStatus.disabled": ModelCredentialStatus.self,
        "ModelCredentialStatus.none": ModelCredentialStatus.self,
        "ModelCredentialStatus.server": ModelCredentialStatus.self,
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
        "RunState.waiting": RunState.self,
        "SearchSessionsResponse": SearchSessionsResponse.self,
        "SecretRequest": SecretRequest.self,
        "SecretRequest.saved": SecretRequest.self,
        "Session": Session.self,
        "Session.waiting": Session.self,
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

        // A field is read if taking it away changes the value or stops it decoding.
        let original = try JSONDecoder.cloudSWE.decode(JSONValue.self, from: data)
        let ignored = try original.withoutEachField.filter { field in
            guard Self.unread.isDisjoint(with: field.path) else { return false }
            let rest = try JSONEncoder.cloudSWE.encode(field.rest)
            return (try? JSONDecoder.cloudSWE.decode(T.self, from: rest) == value) == true
        }
        #expect(ignored.isEmpty, "\(name) has fields no model reads: \(ignored.map(\.path))")

        if let kept = value as? any Codable & Equatable { try expectReadsBack(kept) }
    }

    /// The values the app keeps on disk read back as they were.
    private func expectReadsBack<Value: Codable & Equatable>(_ value: Value) throws {
        #expect(try JSONDecoder.cloudSWE.decode(Value.self, from: JSONEncoder.cloudSWE.encode(value)) == value)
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
        guard case .message(let message) = try fixture("Entry.message.json", as: Entry.self).body else {
            Issue.record("Entry.message")
            return
        }
        #expect(message.sent == .init(operationId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d", steered: true))

        guard case .failed(let failure) = try fixture("RunState.failed.json", as: RunState.self) else {
            Issue.record("RunState.failed")
            return
        }
        #expect(failure.code == .known(.rateLimited))

        guard case .entries(let event) = try fixture("SessionEvent.entries.json", as: SessionEvent.self) else {
            Issue.record("SessionEvent.entries")
            return
        }
        #expect(event.after == EntryID("4"))
        guard case .tool(let tool) = event.entries.first?.body else {
            Issue.record("Entry.tool")
            return
        }
        #expect(tool.outcome == .succeeded(output: "12 passed"))

        let content = try fixture("FileContent.too_large.json", as: FileContent.self)
        #expect(content.kind == .tooLarge(limit: 1_048_576))

        let command = try fixture("BackgroundCommand.exited.json", as: BackgroundCommand.self)
        guard case .exited(let exited) = command.state else {
            Issue.record("BackgroundCommand.exited")
            return
        }
        #expect(exited.termination == .known(.stopped) && exited.stoppedBy == .known(.user))

        let status = try fixture("ModelCredentialStatus.none.json", as: ModelCredentialStatus.self)
        #expect(status.source == .known(.noKey) && !status.configured)

        let session = try fixture("Session.json", as: Session.self)
        #expect(session.model.effort == .known(.high))
        #expect(session.createdAt == Timestamp.date(from: "2026-11-16T09:30:00Z"))
    }
}

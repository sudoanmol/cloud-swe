import Foundation

@testable import CloudSWE

/// Values for the stream tests, each built from a file in `protocol/fixtures`, so they stay what the server sends.
nonisolated enum ConversationSamples {
    static func fixture<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder.cloudSWE.decode(type, from: Fixtures.data(name))
    }

    /// `Snapshot.json`: conversation `1`, entries 3, 4 and 5, a cursor to older ones and a live layer.
    static func snapshot() throws -> Snapshot {
        try fixture(Snapshot.self, "Snapshot.json")
    }

    /// A snapshot of `conversation` holding `entries`, with the fixture's live layer unless given one.
    static func snapshot(
        conversation: String = "1",
        session: Session? = nil,
        entries: [Entry],
        cursor: String? = nil,
        live: LiveState? = nil
    ) throws -> Snapshot {
        let base = try snapshot()
        return Snapshot(
            conversationId: ConversationID(conversation),
            session: try session ?? self.session(active: conversation),
            history: HistoryResponse(entries: entries, nextCursor: cursor.map { Cursor($0) }),
            live: live ?? base.live
        )
    }

    /// `Session.json` with another active conversation and title.
    static func session(active: String = "1", title: String = "Fix the login bug") throws -> Session {
        var fields = try objectFixture("Session.json")
        fields["activeConversationId"] = .string(active)
        fields["title"] = .string(title)
        return try reencode(.object(fields), as: Session.self)
    }

    /// `SessionEvent.live.json`'s live layer.
    static func live() throws -> LiveState {
        guard case .live(let live) = try fixture(SessionEvent.self, "SessionEvent.live.json") else {
            throw SampleError.wrongKind
        }
        return live
    }

    /// `Entry.message.json` under another ID and text.
    static func message(_ id: String, _ text: String = "Next") throws -> Entry {
        let base = try fixture(Entry.self, "Entry.message.json")
        let body = Entry.Message(role: Open(.user), content: [.text(text)], status: Open(.committed))
        return Entry(id: EntryID(id), createdAt: base.createdAt, body: .message(body))
    }

    /// `Entry.tool.json` under another ID, with `outcome`.
    static func tool(_ id: String, _ outcome: ToolOutcome) throws -> Entry {
        let base = try fixture(Entry.self, "Entry.tool.json")
        guard case .tool(let tool) = base.body else { throw SampleError.wrongKind }
        let changed = ToolActivity(
            toolCallId: ToolCallID("toolu_\(id)"),
            parentToolCallId: tool.parentToolCallId,
            taskId: tool.taskId,
            name: tool.name,
            arguments: tool.arguments,
            outcome: outcome,
            structuredOutput: tool.structuredOutput,
            details: tool.details,
            nestedCalls: tool.nestedCalls,
            images: tool.images
        )
        return Entry(id: EntryID(id), createdAt: base.createdAt, body: .tool(changed))
    }

    /// `ToolOutcome.uncertain.json`.
    static func uncertain() throws -> ToolOutcome {
        try fixture(ToolOutcome.self, "ToolOutcome.uncertain.json")
    }

    /// An event kind this app doesn't know, as a newer server might send.
    static func unknownEvent() throws -> SessionEvent {
        try JSONDecoder.cloudSWE.decode(SessionEvent.self, from: Data(#"{"kind":"future","value":1}"#.utf8))
    }

    private static func objectFixture(_ name: String) throws -> [String: JSONValue] {
        guard case .object(let fields) = try fixture(JSONValue.self, name) else { throw SampleError.wrongKind }
        return fields
    }

    private static func reencode<T: Decodable>(_ value: JSONValue, as type: T.Type) throws -> T {
        try JSONDecoder.cloudSWE.decode(type, from: JSONEncoder.cloudSWE.encode(value))
    }

    enum SampleError: Error { case wrongKind }
}

nonisolated extension StreamMessage {
    static func snapshot(_ snapshot: Snapshot) -> StreamMessage {
        StreamMessage(id: snapshot.history.entries.last?.id.rawValue ?? "", event: .snapshot(snapshot))
    }

    static func session(_ session: Session) -> StreamMessage {
        StreamMessage(id: nil, event: .session(session))
    }

    /// Carries the `id:` the server sets: the newest entry the client then holds, which is the last one sent unless
    /// the event only sends held entries again.
    static func entries(after: String?, _ entries: [Entry], id: String? = nil) -> StreamMessage {
        StreamMessage(
            id: id ?? entries.last?.id.rawValue,
            event: .entries(SessionEvent.Entries(after: after.map { EntryID($0) }, entries: entries))
        )
    }

    static func live(_ live: LiveState) -> StreamMessage {
        StreamMessage(id: nil, event: .live(live))
    }
}

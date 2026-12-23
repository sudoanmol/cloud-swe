import Foundation

/// A server ID that can't be mixed up with another kind: `SessionID` and `EntryID` are different types over the
/// same string. It encodes as the bare string the server sends.
nonisolated struct Identifier<Owner>: Hashable, Sendable, RawRepresentable, Codable, CustomStringConvertible {
    let rawValue: String

    init(rawValue: String) { self.rawValue = rawValue }
    init(_ rawValue: String) { self.rawValue = rawValue }

    var description: String { rawValue }

    /// A new client-made UUID, lowercased as the server's `z.uuid()` expects. Operation and attachment IDs are made
    /// this way, once, before the first send.
    static func random() -> Self { Self(UUID().uuidString.lowercased()) }
}

typealias SessionID = Identifier<Session>
typealias OperationID = Identifier<OperationReceipt>
typealias RunID = Identifier<RunState>
typealias WorkspaceID = Identifier<Workspace>
typealias EntryID = Identifier<Entry>
typealias ToolCallID = Identifier<ToolActivity>
typealias ConversationID = Identifier<ConversationRef>
typealias AttachmentID = Identifier<Attachment>

nonisolated enum Page {}
typealias Cursor = Identifier<Page>

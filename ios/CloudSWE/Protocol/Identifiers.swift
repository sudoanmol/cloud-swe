import Foundation

/// A server ID that can't be mixed up with another kind: `SessionID` and `EntryID` are different types over the
/// same string. It encodes as the bare string the server sends.
nonisolated struct Identifier<Tag>: Hashable, Sendable, RawRepresentable, Codable, CustomStringConvertible {
    let rawValue: String

    init(rawValue: String) { self.rawValue = rawValue }
    init(_ rawValue: String) { self.rawValue = rawValue }

    init(from decoder: any Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    var description: String { rawValue }
}

extension Identifier {
    /// A new client-made UUID, lowercased as the server's `z.uuid()` expects. Operation and attachment IDs are made
    /// this way, once, before the first send.
    static func random() -> Self { Self(UUID().uuidString.lowercased()) }
}

nonisolated enum SessionTag {}
nonisolated enum OperationTag {}
nonisolated enum RunTag {}
nonisolated enum WorkspaceTag {}
nonisolated enum EntryTag {}
nonisolated enum ToolCallTag {}
nonisolated enum ConversationTag {}
nonisolated enum AttachmentTag {}
nonisolated enum CursorTag {}

typealias SessionID = Identifier<SessionTag>
typealias OperationID = Identifier<OperationTag>
typealias RunID = Identifier<RunTag>
typealias WorkspaceID = Identifier<WorkspaceTag>
typealias EntryID = Identifier<EntryTag>
typealias ToolCallID = Identifier<ToolCallTag>
typealias ConversationID = Identifier<ConversationTag>
typealias AttachmentID = Identifier<AttachmentTag>
typealias Cursor = Identifier<CursorTag>

import Foundation

/// A conversation for a client that holds none of it: `GET …/snapshot`, and the `snapshot` event.
nonisolated struct Snapshot: Hashable, Sendable, Decodable {
    let conversationId: ConversationID
    let session: Session
    /// The newest committed entries; older ones through history from `history.nextCursor`.
    let history: HistoryResponse
    let live: LiveState
}

/// One event of `GET …/c/:conversationId/events`. The SSE `event:` line is the kind and `data:` this JSON. How to
/// apply each is "What a client does with the stream" in `protocol/README.md`.
nonisolated enum SessionEvent: Hashable, Sendable, Decodable {
    /// Replaces everything live. Comes on connect without a usable cursor, and at any time as a reset.
    case snapshot(Snapshot)
    /// Replaces the session; also the heartbeat, at least every 15 seconds.
    case session(Session)
    /// Committed entries to replace by ID or append.
    case entries(Entries)
    /// Replaces the live layer whole.
    case live(LiveState)
    case unknown(String)

    struct Entries: Hashable, Sendable, Decodable {
        /// The newest entry this connection sent before; a client whose own newest differs has missed some.
        let after: EntryID?
        let entries: [Entry]
    }

    private enum CodingKeys: CodingKey { case kind, snapshot, session, live }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "snapshot": self = .snapshot(try container.decode(Snapshot.self, forKey: .snapshot))
        case "session": self = .session(try container.decode(Session.self, forKey: .session))
        case "entries": self = .entries(try Entries(from: decoder))
        case "live": self = .live(try container.decode(LiveState.self, forKey: .live))
        case let kind: self = .unknown(kind)
        }
    }
}

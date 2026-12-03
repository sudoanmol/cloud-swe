import Foundation

/// A conversation for a client that holds none of it: `GET …/snapshot`, and the `snapshot` event.
nonisolated struct Snapshot: Hashable, Sendable, Codable {
    let conversationId: ConversationID
    let session: Session
    /// The newest committed entries; older ones through history from `history.nextCursor`.
    let history: HistoryResponse
    let live: LiveState
}

/// One event of `GET …/c/:conversationId/events`. The SSE `event:` line is the kind and `data:` this JSON. How to
/// apply each is "What a client does with the stream" in `protocol/README.md`.
nonisolated enum SessionEvent: Hashable, Sendable, Codable {
    /// Replaces everything live. Comes on connect without a usable cursor, and at any time as a reset.
    case snapshot(Snapshot)
    /// Replaces the session; also the heartbeat, at least every 15 seconds.
    case session(Session)
    /// Committed entries to replace by ID or append.
    case entries(Entries)
    /// Replaces the live layer whole.
    case live(LiveState)
    case unknown(UnknownVariant)

    struct Entries: Hashable, Sendable, Codable {
        /// The newest entry this connection sent before; a client whose own newest differs has missed some.
        let after: EntryID?
        let entries: [Entry]
    }

    private enum CodingKeys: String, CodingKey { case kind, snapshot, session, after, entries, live }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "snapshot": self = .snapshot(try container.decode(Snapshot.self, forKey: .snapshot))
        case "session": self = .session(try container.decode(Session.self, forKey: .session))
        case "entries": self = .entries(try Entries(from: decoder))
        case "live": self = .live(try container.decode(LiveState.self, forKey: .live))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .snapshot(let snapshot):
            try container.encode("snapshot", forKey: .kind)
            try container.encode(snapshot, forKey: .snapshot)
        case .session(let session):
            try container.encode("session", forKey: .kind)
            try container.encode(session, forKey: .session)
        case .entries(let entries):
            // `after` is nullable, not optional: always written.
            try container.encode("entries", forKey: .kind)
            try container.encode(entries.after, forKey: .after)
            try container.encode(entries.entries, forKey: .entries)
        case .live(let live):
            try container.encode("live", forKey: .kind)
            try container.encode(live, forKey: .live)
        case .unknown:
            break
        }
    }
}

/// `GET …/events?after=<entry ID>`: resume after that committed entry. A `Last-Event-ID` header wins over it.
nonisolated struct EventsQuery: Hashable, Sendable {
    var after: EntryID?

    var queryItems: [URLQueryItem] {
        after.map { [URLQueryItem(name: "after", value: $0.rawValue)] } ?? []
    }
}

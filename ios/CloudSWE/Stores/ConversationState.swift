import Foundation

/// One conversation's transcript as the app holds it, kept by the rules in "What a client does with the stream" in
/// `protocol/README.md` (cited below as "rule N"). Pure: no clock and no network. `ConversationStore` drives it.
nonisolated struct ConversationState: Equatable, Sendable {
    /// What the store does after an event.
    enum Next: Hashable, Sendable {
        /// Keep reading this stream.
        case proceed
        /// Close this stream and open the same conversation's again with this resume (rule 5's gap).
        case reconnect(StreamResume)
        /// The session was rewound (rule 10). The state already holds the new conversation; close this stream and open
        /// the new one's.
        case switchConversation(Switch)
    }

    struct Switch: Hashable, Sendable {
        let conversation: ConversationID
        let resume: StreamResume
        /// Held entries removed because they were cut, oldest first.
        let dropped: [EntryID]
    }

    /// What lies before the first held entry.
    private enum Older: Equatable, Sendable {
        /// Nothing: the held entries start at the conversation's first, or nothing is held.
        case none
        /// More, paged back with this cursor, which works only in the conversation that issued it.
        case cursor(Cursor, ConversationID)
    }

    /// A rewind this app made: the conversation it moved to and the entry it cut before.
    private struct Rewind: Equatable, Sendable {
        let conversation: ConversationID
        let cut: EntryID
    }

    /// The conversation the stream belongs to. It changes on a rewind.
    private(set) var conversation: ConversationID
    /// Null until the first `snapshot` or `session`.
    private(set) var session: Session?
    /// Every committed entry held, oldest first: older pages fetched through history, then the tail.
    private(set) var entries: [Entry]
    private(set) var live: LiveState
    /// The agent's messages this app watched stream before they committed, with the time each started. The live
    /// message and its entry carry the same start time, so the transcript draws the two as one row
    /// (`TranscriptBuilder.streamedID`). A new row in its place, above a long answer, left the transcript blank.
    private(set) var streamed: [EntryID: Date]
    /// The last SSE `id:` received; empty means none (rule 1).
    private(set) var lastId: String
    private var older: Older
    private var expectedRewind: Rewind?

    /// Holds nothing yet: the first connection is opened without a cursor and starts with a `snapshot`.
    init(conversation: ConversationID) {
        self.conversation = conversation
        session = nil
        entries = []
        live = .idle
        streamed = [:]
        lastId = ""
        older = .none
    }

    /// Holds what a snapshot holds, as if it came as the first event.
    init(snapshot: Snapshot) {
        self.init(conversation: snapshot.conversationId)
        replace(with: snapshot)
        lastId = snapshot.history.entries.last?.id.rawValue ?? ""
    }

    /// Pages `history` back from the first held entry (rule 9); null when there is nothing older to fetch.
    var nextCursor: Cursor? {
        if case .cursor(let cursor, let issuer) = older, issuer == conversation { cursor } else { nil }
    }

    /// How the next connection opens (rules 6 and 8).
    var resume: StreamResume {
        if holdsUncertainTool || lastId.isEmpty { return .fresh }
        return .lastEventID(lastId)
    }

    /// Rule 6: a committed tool entry whose outcome is `uncertain` is provisional, so a reconnect takes a snapshot.
    var holdsUncertainTool: Bool {
        entries.contains(where: \.isUncertainTool)
    }

    /// Applies one event and says what to do next.
    mutating func apply(_ message: StreamMessage) -> Next {
        switch message.event {
        case .snapshot(let snapshot):
            replace(with: snapshot)
        case .session(let session):
            self.session = session  // Rule 4.
        case .entries(let event):
            // Rule 5: `after` is what this connection sent before; a different `lastId` means entries were missed.
            guard (event.after?.rawValue ?? "") == lastId else { return .reconnect(resume) }
            merge(event.entries)
        case .live(let live):
            self.live = live  // Rule 7.
        case .unknown:
            // Not applied, so its `id:` is not taken either: rule 2 moves `lastId` after applying an event.
            return .proceed
        }
        if let id = message.id { lastId = id }  // Rule 2.
        return switchIfRewound(after: message.event)
    }

    /// Rule 9: an older page from `history`, asked for with `cursor`. Ignored when the cursor moved meanwhile (a
    /// snapshot replaced it, or the conversation switched), because the page no longer ends at the first held entry.
    mutating func prepend(_ page: HistoryResponse, requestedWith cursor: Cursor) {
        guard cursor == nextCursor else { return }
        let held = Set(entries.map(\.id))
        entries = page.entries.filter { !held.contains($0.id) } + entries
        older = page.nextCursor.map { .cursor($0, conversation) } ?? .none
    }

    /// Records a rewind this app made, from its receipt. When the session's move to `conversation` arrives, the held
    /// entries from `cut` on are dropped and, when nothing older is missing, the new stream continues after the newest
    /// one left instead of from a snapshot (rule 10).
    mutating func expectRewind(to conversation: ConversationID, cut: EntryID) {
        guard conversation != self.conversation else { return }
        expectedRewind = Rewind(conversation: conversation, cut: cut)
    }

    /// Rule 3: the snapshot replaces the session, the tail, the cursor and the live layer, and held entries older than
    /// the new tail stay. They can be placed only when the tail's first entry is held, so the two join without a gap,
    /// and kept only while a cursor of this conversation still pages back from them. Otherwise the held entries are
    /// dropped rather than shown out of order, and paging back from the snapshot's cursor fetches them again.
    ///
    /// Rule 6 reaches the older pages too: one holding an uncertain tool entry is dropped, since the snapshot doesn't
    /// say how it resolved and keeping it would make every later reconnect take a snapshot. Paging back fetches it
    /// as it is now.
    private mutating func replace(with snapshot: Snapshot) {
        session = snapshot.session
        live = snapshot.live
        let tail = snapshot.history.entries
        let pageable = switch older {
        case .none: true
        case .cursor(_, let issuer): issuer == snapshot.conversationId
        }
        if pageable, let first = tail.first, let index = entries.firstIndex(where: { $0.id == first.id }), index > 0,
            !entries[..<index].contains(where: \.isUncertainTool)
        {
            entries = Array(entries[..<index]) + tail
        } else {
            entries = tail
            older = snapshot.history.nextCursor.map { .cursor($0, snapshot.conversationId) } ?? .none
        }
    }

    /// Rule 5: each entry replaces the held one with its ID, or is appended. An old ID can come again: a tool entry
    /// whose outcome changed.
    ///
    /// One entry, as nearly every event carries, is looked for from the newest back: one that comes again is nearly
    /// always among the last few, and a new one costs a pass over the IDs, with no table of every ID built per event.
    /// A batch builds that table once, so a hundred new entries don't each pass over every held one.
    private mutating func merge(_ incoming: [Entry]) {
        // The server sends a message's entry before the live layer that drops it, so the message is still live here.
        if let start = live.message?.createdAt,
            let committed = incoming.last(where: { $0.isAssistantMessage && $0.createdAt == start })
        {
            streamed[committed.id] = start
        }
        guard incoming.count > 1 else {
            guard let entry = incoming.first else { return }
            if let position = entries.lastIndex(where: { $0.id == entry.id }) {
                entries[position] = entry
            } else {
                entries.append(entry)
            }
            return
        }
        var positions = Dictionary(entries.indices.map { (entries[$0].id, $0) }, uniquingKeysWith: { $1 })
        for entry in incoming {
            if let position = positions[entry.id] {
                entries[position] = entry
            } else {
                positions[entry.id] = entries.count
                entries.append(entry)
            }
        }
    }

    /// Rule 10: after a `session` or `snapshot`, an active conversation other than the stream's means a rewind.
    private mutating func switchIfRewound(after event: SessionEvent) -> Next {
        let target: ConversationID
        switch event {
        case .session(let session): target = session.activeConversationId
        case .snapshot(let snapshot): target = snapshot.session.activeConversationId
        default: return .proceed
        }
        guard target != conversation else { return .proceed }

        let rewind = expectedRewind
        expectedRewind = nil
        conversation = target
        live = .idle
        lastId = ""

        var dropped: [EntryID] = []
        if let rewind, rewind.conversation == target, let cut = entries.firstIndex(where: { $0.id == rewind.cut }) {
            dropped = entries[cut...].map(\.id)
            entries.removeSubrange(cut...)
            // The entries above the cut keep their IDs in the new conversation. Held from the first one on, they need
            // no cursor, so the stream continues after the newest without a snapshot.
            if older == .none, let newest = entries.last {
                lastId = newest.id.rawValue
                return .switchConversation(Switch(conversation: target, resume: .after(newest.id), dropped: dropped))
            }
        }
        // Without a cursor: the snapshot that follows keeps the held entries above the cut, which share their IDs with
        // the new conversation, and replaces the rest (rule 3).
        return .switchConversation(Switch(conversation: target, resume: .fresh, dropped: dropped))
    }
}

nonisolated extension Entry {
    var isAssistantMessage: Bool {
        if case .message(let message) = body { message.role.known == .assistant } else { false }
    }

    /// A committed tool entry whose outcome is `uncertain`: provisional until a snapshot says otherwise (rule 6).
    var isUncertainTool: Bool {
        if case .tool(let tool) = body, case .uncertain = tool.outcome { true } else { false }
    }
}

extension LiveState {
    /// Nothing streaming and no tool running.
    nonisolated static let idle = LiveState(message: nil, tools: [], toolsTruncated: false)
}

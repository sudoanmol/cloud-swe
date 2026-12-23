#if DEBUG
import Foundation

/// The session and conversation routes.
nonisolated extension SampleService {
    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        try await answerOnce(request.operationId, .createSession(request)) { box in
            let isKnown = box.state.environments.contains { $0.name == request.environment }
            try require(request.environment == nil || isKnown, else: .unknownEnvironment)
            let session = Sample.session(
                id: SessionID(Sample.uuid(900_000 + box.nextNumber())), title: nil,
                model: Sample.model(request.model ?? .standard),
                // The server answers once the sandbox runs; without `actLikeTheServer` it stays starting, for tests.
                workspace: box.pace == nil ? .starting : .running, environment: request.environment,
                repos: request.repo.map { [Sample.repo(url: $0.url)] } ?? [], updatedAt: box.now)
            box.state.add(session)
            return CreateSessionResponse(operationId: request.operationId, session: session)
        }
    }

    func sessions(archived: Bool, after cursor: Cursor?) async throws -> ListSessionsResponse {
        try await answer(.sessions(archived: archived, after: cursor)) { box in
            let rows = box.state.summaries.filter { ($0.archivedAt != nil) == archived }
            let (page, next) = try box.state.page(rows, list: archived ? "archived" : "activity", cursor) { $0 }
            return ListSessionsResponse(sessions: page, nextCursor: next)
        }
    }

    func searchSessions(_ query: String, after cursor: Cursor?) async throws -> SearchSessionsResponse {
        try await answer(.searchSessions(query, after: cursor)) { box in
            let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
            let isFit = 1...SearchLimits.terms ~= words.count && query.count <= SearchLimits.query
            try require(isFit, else: .invalidRequest)
            let hits = box.state.summaries.compactMap { row in
                Sample.match(row, words: words).map { SearchSessionsResponse.Result(session: row, match: $0) }
            }
            let (page, next) = try box.state.page(hits, list: "search", cursor, row: \.session)
            return SearchSessionsResponse(results: page, nextCursor: next)
        }
    }

    func session(_ id: SessionID) async throws -> Session {
        try await answer(.session(id)) { try $0.state.session(id) }
    }

    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session {
        try await answer(.updateSession(id, request)) { box in
            let title = request.title?.trimmingCharacters(in: .whitespacesAndNewlines)
            try require(title != nil || request.model != nil, else: .invalidRequest)
            try require(1...SessionLimits.title ~= title?.utf16.count ?? 1, else: .invalidRequest)
            return try box.change(id) { session in
                if let title { session.title = title }
                if var choice = request.model {
                    choice.effort = choice.effort ?? session.model.effort.known
                    session.model = Sample.model(choice)
                }
            }
        }
    }

    func archiveSession(_ id: SessionID) async throws -> Session {
        try await answer(.archiveSession(id)) { box in
            let now = box.now
            return try box.change(id) { $0.archivedAt = $0.archivedAt ?? now }
        }
    }

    func unarchiveSession(_ id: SessionID) async throws -> Session {
        try await answer(.unarchiveSession(id)) { box in
            try box.change(id) { $0.archivedAt = nil }
        }
    }

    // MARK: One conversation

    /// Idle, the message becomes an entry and starts a run. Busy, it waits in `pending`, or `reject` mode refuses it.
    func submitMessage(
        _ request: SubmitMessageRequest, to conversation: ConversationRef
    ) async throws -> OperationReceipt {
        let receipt = try await answerOnce(request.operationId, .submitMessage(request, conversation)) { box in
            let held = try box.activeSession(conversation)
            try require(box.state.hasKey(for: held.model), else: .modelUnavailable)
            let (text, attachments) = (request.text, request.attachments ?? [])
            try require(!text.isBlank && text.utf16.count <= MessageLimits.text, else: .invalidRequest)
            try require(attachments.count <= AttachmentLimits.perMessage, else: .invalidRequest)
            let isUploaded = attachments.allSatisfy { box.state.attachments[.init(id: $0, original: false)] != nil }
            try require(isUploaded, else: .attachmentNotFound)

            let run = RunID(Sample.uuid(800_000 + box.nextNumber()))
            let isBusy = held.goingRun != nil
            let now = box.now
            if isBusy {
                try require(request.mode != .reject, else: .sessionBusy)
                try require(held.pending.count < SessionLimits.pendingInputs, else: .inputQueueFull)
            } else {
                // An idle chat takes it at once, whatever its mode: it starts a run of its own.
                let entry = Sample.user(
                    text, id: box.state.nextEntryID, images: attachments, at: now,
                    sent: .init(operationId: request.operationId, steered: false))
                box.commit([entry], to: conversation)
                if let row = box.state.summaries.firstIndex(where: { $0.id == held.id }) {
                    box.state.summaries[row].preview = String(text.prefix(SessionLimits.preview))
                }
            }
            try box.change(conversation.session) { session in
                session.title = session.title ?? Sample.title(from: text)
                if isBusy {
                    session.pending.append(
                        PendingInput(
                            operationId: request.operationId, runId: run, mode: Open(request.mode),
                            status: Open(.queued), text: text, attachments: attachments))
                } else {
                    session.run = .running(run)
                    session.updatedAt = now
                }
            }
            return OperationReceipt(
                operationId: request.operationId, conversationId: conversation.conversation, runId: run,
                status: "accepted")
        }
        if request.mode == .steer { read(steer: request.operationId, in: conversation) }
        reply(to: receipt.runId, in: conversation)
        return receipt
    }

    /// A waiting message is withdrawn and restored. Cancelling the run itself ends it at once and restores every
    /// waiting message.
    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        try await answerOnce(request.operationId, .cancelRun(request, conversation)) { box in
            let held = try box.activeSession(conversation)
            var withdrawn = held.pending.filter { $0.runId == request.runId }
            let endsRun = withdrawn.isEmpty
            if endsRun {
                try require(held.goingRun == request.runId, else: .runNotActive)
                withdrawn = held.pending
            }
            try box.change(conversation.session) { session in
                session.pending.removeAll(where: withdrawn.contains)
                if endsRun { session.run = .cancelled(request.runId) }
            }
            return CancelRunResponse(
                operationId: request.operationId, conversationId: conversation.conversation, runId: request.runId,
                status: "accepted",
                restoredMessages: withdrawn.map {
                    RestoredMessage(operationId: $0.operationId, mode: $0.mode, text: $0.text, attachments: $0.attachments)
                })
        }
    }

    /// Leaves the session compacting: nothing here ends it.
    func compact(_ conversation: ConversationRef) async throws {
        try await answer(.compact(conversation)) { box in
            try require(try box.activeSession(conversation).compaction == nil, else: .compactionRunning)
            try box.change(conversation.session) { $0.compaction = CompactionState() }
        }
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        try await answerOnce(request.operationId, .rewind(request, conversation)) { box in
            let held = try box.activeSession(conversation)
            let isIdle = held.goingRun == nil && held.pending.isEmpty && held.compaction == nil
            try require(isIdle, else: .sessionNotIdle)
            let entries = box.state.entries[conversation] ?? []
            let cut = try require(entries.firstIndex { $0.id == request.before }, else: .entryNotFound)
            let known = box.state.entries.keys
                .filter { $0.session == held.id }.compactMap { Int($0.conversation.rawValue) }
            let forked = ConversationID(String((known.max() ?? 1) + 1))
            box.state.entries[ConversationRef(session: held.id, conversation: forked)] = Array(entries[..<cut])
            let now = box.now
            let changed = try box.change(held.id) { session in
                session.activeConversationId = forked
                session.run = .idle
                session.updatedAt = now
            }
            // The old conversation's streams learn of the switch from this session.
            box.publish(.session(changed), to: conversation)
            return RewindReceipt(
                operationId: request.operationId, conversationId: forked, status: "accepted")
        }
    }

    func history(of conversation: ConversationRef, before cursor: Cursor) async throws -> HistoryResponse {
        try await answer(.history(conversation, before: cursor)) { box in
            _ = try box.knownSession(conversation)
            return try box.state.history(of: conversation, before: cursor)
        }
    }
}

nonisolated extension SampleBox {
    /// The session, when it holds this conversation.
    func knownSession(_ conversation: ConversationRef) throws -> Session {
        let session = try state.session(conversation.session)
        let isKnown = session.activeConversationId == conversation.conversation || state.entries[conversation] != nil
        try require(isKnown, else: .conversationNotFound)
        return session
    }

    /// The session, when this conversation is the one that takes messages.
    func activeSession(_ conversation: ConversationRef) throws -> Session {
        let session = try knownSession(conversation)
        try require(session.activeConversationId == conversation.conversation, else: .conversationNotActive)
        return session
    }

    func snapshot(of conversation: ConversationRef) throws -> Snapshot {
        Snapshot(
            conversationId: conversation.conversation, session: try knownSession(conversation),
            history: try state.history(of: conversation, before: nil),
            live: state.live[conversation] ?? .idle)
    }
}

nonisolated extension SampleState {
    /// One page of a list, newest first. A cursor is the position the previous page ended on.
    func page<Item>(
        _ items: [Item], list: String, _ cursor: Cursor?, row: (Item) -> SessionSummary
    ) throws -> ([Item], Cursor?) {
        func position(_ item: Item) -> String {
            let row = row(item)
            let date = list == "archived" ? row.archivedAt ?? row.updatedAt : row.updatedAt
            return "\(list):\(Timestamp.string(from: date)):\(row.id.rawValue)"
        }
        try require(cursor?.rawValue.hasPrefix("\(list):") != false, else: .invalidCursor)
        var rest = items.sorted { position($0) > position($1) }
        if let cursor { rest.removeAll { position($0) >= cursor.rawValue } }
        let page = Array(rest.prefix(pageSize ?? 50))
        return (page, rest.count > page.count ? page.last.map { Cursor(position($0)) } : nil)
    }

    /// The entries just older than the cursor, or the newest ones. A cursor works only in its own conversation.
    func history(of conversation: ConversationRef, before cursor: Cursor?) throws -> HistoryResponse {
        let held = entries[conversation] ?? []
        func position(_ entry: Entry) -> Cursor {
            Cursor("history:\(conversation.session):\(conversation.conversation):\(entry.id.rawValue)")
        }
        var end = held.count
        if let cursor { end = try require(held.firstIndex { position($0) == cursor }, else: .invalidCursor) }
        let start = max(0, end - (pageSize ?? HistoryLimits.page))
        return HistoryResponse(entries: Array(held[start..<end]), nextCursor: start > 0 ? position(held[start]) : nil)
    }

    /// Entry IDs are numbers that only grow across a session's conversations.
    var nextEntryID: EntryID {
        let newest = entries.values.joined().compactMap { Int($0.id.rawValue) }.max() ?? 0
        return EntryID(String(newest + 1))
    }
}

nonisolated extension Session {
    /// The run that is going, so a new message waits.
    fileprivate var goingRun: RunID? {
        switch run {
        case .running(let id), .cancelling(let id): id
        case .retrying(let run): run.runId
        default: nil
        }
    }
}

nonisolated extension Sample {
    /// Where the server's search (`server/src/sessions/search.ts`) finds every word: the field holding the most of
    /// them, title first on a tie.
    fileprivate static func match(_ row: SessionSummary, words: [String]) -> SessionMatch? {
        let preview = row.preview ?? ""
        let fields = [row.title ?? "", row.baseRepo?.name ?? "", preview].map { $0.lowercased() }
        guard words.allSatisfy({ word in fields.contains { $0.contains(word) } }) else { return nil }
        let counts = fields.map { field in Set(words).count { field.contains($0) } }
        switch counts.firstIndex(of: counts.max() ?? 0) {
        case 0: return .title
        case 1: return .repo
        default: return .preview(snippet: snippet(of: preview, around: words))
        }
    }

    private static func snippet(of text: String, around words: [String]) -> String {
        let found = words.lazy.compactMap { text.range(of: $0, options: .caseInsensitive) }.first
        let at = found.map { text.distance(from: text.startIndex, to: $0.lowerBound) } ?? 0
        let start = max(0, at - 30)
        let room = SearchLimits.snippet - 2
        let body = String(text.dropFirst(start).prefix(room))
        return (start > 0 ? "…" : "") + body + (start + room < text.count ? "…" : "")
    }
}
#endif

#if DEBUG
import Foundation

/// The session and conversation routes.
nonisolated extension SampleService {
    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        try await answer(.createSession(request)) { box in
            if let receipt = box.receipts[request.operationId] {
                guard case .created(let first, let id) = receipt, first == request else {
                    throw ServiceError.refusal(.operationConflict)
                }
                return CreateSessionResponse(operationId: request.operationId, session: try box.state.session(id))
            }
            if let name = request.environment, !box.state.environments.contains(where: { $0.name == name }) {
                throw ServiceError.refusal(.unknownEnvironment)
            }
            let id = SessionID(Sample.uuid(900_000 + box.nextNumber()))
            let session = Sample.session(
                id: id, title: nil,
                model: Sample.model(request.model?.id ?? .opus, effort: request.model?.effort ?? .default),
                // The server answers once the sandbox runs; without `actLikeTheServer` it stays starting, for tests.
                workspace: box.playsAgent ? .running : .starting, environment: request.environment, run: .idle,
                repos: request.repo.map { [Sample.repo(url: $0.url)] } ?? [],
                createdAt: box.state.now, updatedAt: box.state.now)
            box.state.add(session)
            box.receipts[request.operationId] = .created(request, id)
            return CreateSessionResponse(operationId: request.operationId, session: session)
        }
    }

    func sessions(_ query: ListSessionsQuery) async throws -> ListSessionsResponse {
        try await answer(.sessions(query)) { box in
            let list = query.archived ? "archived" : "activity"
            let position = { (row: SessionSummary) in
                "\(list):\(Timestamp.string(from: row.archivedAt ?? row.updatedAt)):\(row.id.rawValue)"
            }
            let rows = box.state.summaries.filter { ($0.archivedAt != nil) == query.archived }
            let (page, next) = try box.state.page(rows, list: list, query.cursor, query.limit, position: position)
            return ListSessionsResponse(sessions: page, nextCursor: next)
        }
    }

    func searchSessions(_ query: SearchSessionsQuery) async throws -> SearchSessionsResponse {
        try await answer(.searchSessions(query)) { box in
            let words = query.query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
            guard !words.isEmpty, words.count <= SearchLimits.terms, query.query.count <= SearchLimits.query else {
                throw ServiceError.refusal(.invalidRequest)
            }
            let hits = box.state.summaries.compactMap { row in
                SampleSearch.match(row, words: words).map { SearchSessionsResponse.Result(session: row, match: $0) }
            }
            let position = { (hit: SearchSessionsResponse.Result) in
                "search:\(Timestamp.string(from: hit.session.updatedAt)):\(hit.session.id.rawValue)"
            }
            let (page, next) = try box.state.page(hits, list: "search", query.cursor, query.limit, position: position)
            return SearchSessionsResponse(results: page, nextCursor: next)
        }
    }

    func session(_ id: SessionID) async throws -> Session {
        try await answer(.session(id)) { box in try box.state.session(id) }
    }

    func updateSession(_ id: SessionID, _ request: UpdateSessionRequest) async throws -> Session {
        try await answer(.updateSession(id, request)) { box in
            let title = request.title?.trimmingCharacters(in: .whitespacesAndNewlines)
            if request.title == nil && request.model == nil { throw ServiceError.refusal(.invalidRequest) }
            if let title, title.isEmpty || title.utf16.count > SessionLimits.title {
                throw ServiceError.refusal(.invalidRequest)
            }
            return try box.change(id) { session in
                if let title { session.title = title }
                if let choice = request.model {
                    session.model = Sample.model(choice.id, effort: choice.effort ?? session.model.effort.known ?? .default)
                }
            }
        }
    }

    func archiveSession(_ id: SessionID) async throws -> Session {
        try await answer(.archiveSession(id)) { box in
            let now = box.state.now
            return try box.change(id) { $0.archivedAt = $0.archivedAt ?? now }
        }
    }

    func unarchiveSession(_ id: SessionID) async throws -> Session {
        try await answer(.unarchiveSession(id)) { box in
            try box.change(id) { $0.archivedAt = nil }
        }
    }

    func operation(_ id: OperationID, in session: SessionID) async throws -> OperationLookup {
        try await answer(.operation(id, session)) { box in
            switch box.receipts[id] {
            case .message(_, let conversation, let receipt) where conversation.session == session: .message(receipt)
            case .cancel(_, let conversation, let response) where conversation.session == session: .cancel(response)
            default: throw ServiceError.refusal(.operationNotFound)
            }
        }
    }

    // MARK: One conversation

    /// Idle, the message becomes an entry and starts a run. Busy, it waits in `pending`, or is refused in `reject` mode.
    func submitMessage(
        _ request: SubmitMessageRequest, to conversation: ConversationRef
    ) async throws -> OperationReceipt {
        let receipt = try await answer(.submitMessage(request, conversation)) { box in
            if let first = box.receipts[request.operationId] {
                guard case .message(let body, let ref, let receipt) = first, body == request, ref == conversation else {
                    throw ServiceError.refusal(.operationConflict)
                }
                return receipt
            }
            let session = try box.activeSession(conversation)
            guard box.state.modelCredential.configured else { throw ServiceError.refusal(.modelUnavailable) }
            let attachments = request.attachments ?? []
            let text = request.text
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                text.utf16.count <= MessageLimits.text, attachments.count <= AttachmentLimits.perMessage
            else { throw ServiceError.refusal(.invalidRequest) }
            let uploaded = attachments.allSatisfy { box.state.attachments[.init(id: $0, original: false)] != nil }
            guard uploaded else { throw ServiceError.refusal(.attachmentNotFound) }

            let run = RunID(Sample.uuid(800_000 + box.nextNumber()))
            let isBusy = session.isBusy
            if isBusy {
                if request.mode == .reject { throw ServiceError.refusal(.sessionBusy) }
                if session.pending.count >= SessionLimits.pendingInputs { throw ServiceError.refusal(.inputQueueFull) }
            } else {
                // An idle chat takes it at once, whatever its mode: it starts a run of its own.
                let entry = Sample.user(
                    text, id: box.state.nextEntryID, images: attachments, at: box.state.now,
                    sent: .init(operationId: request.operationId, steered: false))
                box.commit([entry], to: conversation)
            }
            let now = box.state.now
            _ = try box.change(conversation.session) { session in
                if isBusy {
                    session.pending.append(
                        PendingInput(
                            operationId: request.operationId, runId: run, mode: Open(request.mode),
                            status: Open(.queued), text: text, attachments: attachments))
                } else {
                    session.run = .running(run)
                    session.updatedAt = now
                }
                session.title = session.title ?? Sample.title(from: text)
            }
            if !isBusy { box.state.setPreview(String(text.prefix(SessionLimits.preview)), of: conversation.session) }
            let receipt = OperationReceipt(
                operationId: request.operationId, sessionId: conversation.session,
                conversationId: conversation.conversation, runId: run, action: Open(.submitMessage), status: "accepted",
                acceptedAt: now)
            box.receipts[request.operationId] = .message(request, conversation, receipt)
            return receipt
        }
        if request.mode == .steer { read(steer: request.operationId, in: conversation) }
        reply(to: receipt.runId, in: conversation)
        return receipt
    }

    /// A waiting message is withdrawn and restored. Cancelling the run itself ends it at once and restores every
    /// waiting message.
    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        try await answer(.cancelRun(request, conversation)) { box in
            if let first = box.receipts[request.operationId] {
                guard case .cancel(let body, let ref, let response) = first, body == request, ref == conversation else {
                    throw ServiceError.refusal(.operationConflict)
                }
                return response
            }
            let session = try box.activeSession(conversation)
            let withdrawn: [PendingInput]
            let endsRun: Bool
            if session.pending.contains(where: { $0.runId == request.runId }) {
                withdrawn = session.pending.filter { $0.runId == request.runId }
                endsRun = false
            } else if session.isBusy, session.run.runId == request.runId {
                withdrawn = session.pending
                endsRun = true
            } else {
                throw ServiceError.refusal(.runNotActive)
            }
            _ = try box.change(conversation.session) { session in
                session.pending.removeAll { input in withdrawn.contains { $0.runId == input.runId } }
                if endsRun { session.run = .cancelled(request.runId) }
            }
            let response = CancelRunResponse(
                operationId: request.operationId, sessionId: conversation.session,
                conversationId: conversation.conversation, runId: request.runId, action: Open(.cancelRun),
                status: "accepted", acceptedAt: box.state.now,
                restoredMessages: withdrawn.map {
                    RestoredMessage(operationId: $0.operationId, mode: $0.mode, text: $0.text, attachments: $0.attachments)
                })
            box.receipts[request.operationId] = .cancel(request, conversation, response)
            return response
        }
    }

    /// Leaves the session compacting until `emit` ends it.
    func compact(_ request: CompactRequest, in conversation: ConversationRef) async throws {
        try await answer(.compact(request, conversation)) { box in
            let session = try box.activeSession(conversation)
            if session.compaction != nil { throw ServiceError.refusal(.compactionRunning) }
            _ = try box.change(conversation.session) { session in
                session.compaction = CompactionState(reason: Open(.manual), blocking: true, attempt: 1, nextAttemptAt: nil)
            }
        }
    }

    func rewind(_ request: RewindRequest, in conversation: ConversationRef) async throws -> RewindReceipt {
        try await answer(.rewind(request, conversation)) { box in
            if let first = box.receipts[request.operationId] {
                guard case .rewind(let body, let ref, let receipt) = first, body == request, ref == conversation else {
                    throw ServiceError.refusal(.operationConflict)
                }
                return receipt
            }
            let session = try box.activeSession(conversation)
            guard !session.isBusy, session.pending.isEmpty, session.compaction == nil else {
                throw ServiceError.refusal(.sessionNotIdle)
            }
            let entries = box.state.entries[conversation] ?? []
            guard let cut = entries.firstIndex(where: { $0.id == request.before }) else {
                throw ServiceError.refusal(.entryNotFound)
            }
            let newest = box.state.entries.keys.filter { $0.session == conversation.session }
                .compactMap { Int($0.conversation.rawValue) }.max() ?? 1
            let forked = ConversationRef(session: conversation.session, conversation: ConversationID(String(newest + 1)))
            box.state.entries[forked] = Array(entries[..<cut])
            let now = box.state.now
            let changed = try box.change(conversation.session) { session in
                session.activeConversationId = forked.conversation
                session.run = .idle
                session.updatedAt = now
            }
            // The old conversation's streams learn of the switch from this session.
            box.publish(.session(changed), to: conversation)
            let receipt = RewindReceipt(
                operationId: request.operationId, sessionId: conversation.session, conversationId: forked.conversation,
                action: Open(.rewindConversation), status: "accepted", acceptedAt: now)
            box.receipts[request.operationId] = .rewind(request, conversation, receipt)
            return receipt
        }
    }

    func snapshot(of conversation: ConversationRef) async throws -> Snapshot {
        try await answer(.snapshot(conversation)) { box in try box.snapshot(of: conversation) }
    }

    func history(of conversation: ConversationRef, _ query: PageQuery) async throws -> HistoryResponse {
        try await answer(.history(conversation, query)) { box in
            _ = try box.knownSession(conversation)
            return try box.state.history(of: conversation, before: query.cursor, limit: query.limit ?? 50)
        }
    }
}

nonisolated extension SampleBox {
    /// Changes a session, keeps it and pushes it into the streams of its active conversation.
    mutating func change(_ id: SessionID, _ edit: (inout SessionDraft) -> Void) throws -> Session {
        var draft = SessionDraft(try state.session(id))
        edit(&draft)
        let session = draft.session
        state.store(session)
        publish(.session(session), to: ConversationRef(session: id, conversation: session.activeConversationId))
        return session
    }

    /// The session, when it holds this conversation.
    func knownSession(_ conversation: ConversationRef) throws -> Session {
        let session = try state.session(conversation.session)
        guard session.activeConversationId == conversation.conversation || state.entries[conversation] != nil else {
            throw ServiceError.refusal(.conversationNotFound)
        }
        return session
    }

    /// The session, when this conversation is the one that takes messages.
    func activeSession(_ conversation: ConversationRef) throws -> Session {
        let session = try knownSession(conversation)
        guard session.activeConversationId == conversation.conversation else {
            throw ServiceError.refusal(.conversationNotActive)
        }
        return session
    }

    func snapshot(of conversation: ConversationRef) throws -> Snapshot {
        Snapshot(
            conversationId: conversation.conversation, session: try knownSession(conversation),
            history: try state.history(of: conversation, before: nil, limit: HistoryLimits.page),
            live: state.live[conversation] ?? Sample.live(tools: []))
    }
}

nonisolated extension SampleState {
    /// One page of a list, newest position first. A cursor is the position the previous page ended on.
    func page<Row>(
        _ rows: [Row], list: String, _ cursor: Cursor?, _ limit: Int?, position: (Row) -> String
    ) throws -> ([Row], Cursor?) {
        if let cursor, !cursor.rawValue.hasPrefix("\(list):") { throw ServiceError.refusal(.invalidCursor) }
        var rows = rows.sorted { position($0) > position($1) }
        if let cursor { rows = rows.filter { position($0) < cursor.rawValue } }
        let size = min(limit ?? 50, pageSize ?? 100)
        let page = Array(rows.prefix(size))
        let next = rows.count > size ? page.last.map { Cursor(position($0)) } : nil
        return (page, next)
    }

    /// The entries just older than the cursor, or the newest ones. A cursor works only in its own conversation.
    func history(of conversation: ConversationRef, before cursor: Cursor?, limit: Int) throws -> HistoryResponse {
        let held = entries[conversation] ?? []
        let prefix = "history:\(conversation.session):\(conversation.conversation):"
        var end = held.count
        if let cursor {
            guard cursor.rawValue.hasPrefix(prefix),
                let index = held.firstIndex(where: { $0.id.rawValue == cursor.rawValue.dropFirst(prefix.count) })
            else { throw ServiceError.refusal(.invalidCursor) }
            end = index
        }
        let start = max(0, end - min(limit, pageSize ?? HistoryLimits.page))
        return HistoryResponse(
            entries: Array(held[start..<end]),
            nextCursor: start > 0 ? Cursor(prefix + held[start].id.rawValue) : nil)
    }

    /// Entry IDs are numbers that only grow across a session's conversations.
    var nextEntryID: EntryID {
        let newest = entries.values.joined().compactMap { Int($0.id.rawValue) }.max() ?? 0
        return EntryID(String(newest + 1))
    }

    mutating func setPreview(_ preview: String, of id: SessionID) {
        guard let index = summaries.firstIndex(where: { $0.id == id }) else { return }
        let row = summaries[index]
        summaries[index] = SessionSummary(
            id: row.id, title: row.title, preview: preview, run: row.run, openRequests: row.openRequests,
            activeConversationId: row.activeConversationId, baseRepo: row.baseRepo, archivedAt: row.archivedAt,
            createdAt: row.createdAt, updatedAt: row.updatedAt)
    }
}

nonisolated extension Session {
    /// A run is going, so a new message waits.
    var isBusy: Bool {
        switch run {
        case .running, .cancelling, .retrying: true
        default: false
        }
    }
}

nonisolated extension RunState {
    var runId: RunID? {
        switch self {
        case .running(let id), .cancelling(let id), .completed(let id), .cancelled(let id): id
        case .retrying(let run): run.runId
        case .failed(let run): run.runId
        case .uncertain(let run): run.runId
        case .idle, .unknown: nil
        }
    }
}

/// The server's search over list rows (`server/src/sessions/search.ts`).
nonisolated enum SampleSearch {
    /// Where every word is found: the field holding the most of them, title first on a tie.
    static func match(_ row: SessionSummary, words: [String]) -> SessionMatch? {
        let fields = [row.title ?? "", row.baseRepo?.name ?? "", row.preview ?? ""]
        let lowered = fields.map { $0.lowercased() }
        guard words.allSatisfy({ word in lowered.contains { $0.contains(word) } }) else { return nil }
        let distinct = Set(words)
        let counts = lowered.map { field in distinct.count { field.contains($0) } }
        let best = counts.firstIndex(of: counts.max() ?? 0) ?? 0
        switch best {
        case 0: return .title
        case 1: return .repo
        default: return .preview(snippet: snippet(of: fields[best], around: words))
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

#if DEBUG
import Foundation

/// The agent's requests, background commands, files, changes and images.
nonisolated extension SampleService {
    /// The first answer wins, and a repeat gets it back.
    func answerQuestion(
        _ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest
    ) async throws -> Question {
        try await answer(.answerQuestion(id, session, request)) { box in
            let held = try box.state.session(session)
            guard let question = held.questions.first(where: { $0.id == id }) else {
                throw ServiceError.refusal(.questionNotFound)
            }
            guard question.state == .pending else { return question }
            let decided = Question(
                id: question.id,
                // A decided question drops its option previews.
                questions: question.questions.map(\.withoutPreviews),
                createdAt: question.createdAt,
                state: try Sample.decision(on: question.questions, request, at: box.now))
            _ = try box.change(session) { draft in
                draft.questions = draft.questions.map { $0.id == id ? decided : $0 }
            }
            return decided
        }
    }

    /// A value goes into the session's environment as a network secret, and is then forgotten.
    func answerSecretRequest(
        _ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest
    ) async throws -> SecretRequest {
        let call: SampleCall =
            switch request {
            case .provide(let value, let hosts): .answerSecretRequest(id, session, hosts: hosts, valueLength: value.count)
            case .decline: .answerSecretRequest(id, session, hosts: nil, valueLength: 0)
            }
        return try await answer(call) { box in
            let held = try box.state.session(session)
            guard let secret = held.secretRequests.first(where: { $0.id == id }) else {
                throw ServiceError.refusal(.secretRequestNotFound)
            }
            guard secret.state.known == .pending else { return secret }
            var confirmed: [String]?
            if case .provide(let value, let hosts) = request {
                _ = try box.state.saveNetworkSecret(
                    secret.name, in: secret.environment, value: value, hosts: hosts, header: secret.header)
                confirmed = hosts
            }
            let decided = SecretRequest(
                id: secret.id, environment: secret.environment, name: secret.name, hosts: secret.hosts,
                header: secret.header, reason: secret.reason,
                state: Open(confirmed == nil ? .declined : .provided), confirmedHosts: confirmed,
                createdAt: secret.createdAt, decidedAt: box.now)
            _ = try box.change(session) { draft in
                draft.secretRequests = draft.secretRequests.map { $0.id == id ? decided : $0 }
            }
            return decided
        }
    }

    // MARK: Background commands

    /// The output in `SampleState.outputs` from the asked byte; a command without one has written nothing.
    func backgroundOutput(
        of command: BackgroundCommandID, in session: SessionID, _ query: BackgroundOutputQuery
    ) async throws -> BackgroundOutput {
        try await answer(.backgroundOutput(command, session, query)) { box in
            let held = try box.command(command, in: session)
            let saved = box.state.outputs[command]
            let bytes = Data((saved?.text ?? "").utf8)
            let written = saved?.outputBytes ?? bytes.count
            let first = saved?.offset ?? 0
            let start = min(max(query.offset, first), written)
            return BackgroundOutput(
                command: held, live: held.isOpen && saved?.live != false, offset: start, outputBytes: written,
                skippedBytes: max(0, start - query.offset),
                text: String(decoding: bytes.dropFirst(start - first), as: UTF8.self))
        }
    }

    /// A running command ends as stopped by the user. With the sandbox asleep it only reads `stopping`.
    func stopBackgroundCommand(
        _ command: BackgroundCommandID, in session: SessionID
    ) async throws -> BackgroundCommand {
        try await answer(.stopBackgroundCommand(command, session)) { box in
            let held = try box.command(command, in: session)
            guard held.isOpen else { return held }
            let isAwake = try box.state.session(session).workspace.state.known == .running
            let state: BackgroundCommand.State =
                isAwake
                ? .exited(
                    .init(exitCode: 143, termination: Open(.stopped), stoppedBy: Open(.user), endedAt: box.now))
                : .running(stopping: true)
            let stopped = BackgroundCommand(
                id: held.id, command: held.command, cwd: held.cwd, conversationId: held.conversationId,
                startedAt: held.startedAt, checkedAt: isAwake ? box.now : held.checkedAt, state: state)
            _ = try box.change(session) { draft in
                draft.backgroundCommands = draft.backgroundCommands.map { $0.id == command ? stopped : $0 }
            }
            return stopped
        }
    }

    // MARK: Files and changes

    func files(in session: SessionID, _ query: FilePathQuery) async throws -> DirectoryListing {
        try await answer(.files(session, query)) { box in
            _ = try box.state.session(session)
            guard let listing = box.state.directories[query.path] else { throw ServiceError.refusal(.pathNotFound) }
            return listing
        }
    }

    func searchFiles(in session: SessionID, _ query: FileSearchQuery) async throws -> FileSearchResult {
        try await answer(.searchFiles(session, query)) { box in
            _ = try box.state.session(session)
            let matches = box.state.directories.values.flatMap(\.entries)
                .filter { $0.name.localizedCaseInsensitiveContains(query.query) }
                .sorted { ($0.path.count, $0.path) < ($1.path.count, $1.path) }
            return FileSearchResult(
                query: query.query, matches: Array(matches.prefix(FileLimits.matches)),
                truncated: matches.count > FileLimits.matches)
        }
    }

    func fileContent(in session: SessionID, _ query: FilePathQuery) async throws -> FileContent {
        try await answer(.fileContent(session, query)) { box in
            _ = try box.state.session(session)
            guard let content = box.state.files[query.path] else { throw ServiceError.refusal(.pathNotFound) }
            return content
        }
    }

    /// `SampleState.changes` under the asked scope, without patches when they weren't asked for.
    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes {
        try await answer(.changes(session, query)) { box in
            _ = try box.state.session(session)
            guard let held = box.state.changes, query.repo ?? held.repo == held.repo else {
                throw ServiceError.refusal(.repoNotFound)
            }
            let scope: ChangesScope =
                switch query.scope {
                case .branch: .branch
                case .uncommitted: .uncommitted
                case .commit: .commit
                }
            return Changes(
                repo: held.repo, scope: Open(scope), base: held.base, head: held.head,
                files: query.patches ? held.files : held.files.map(\.withoutPatch), totals: held.totals,
                truncated: held.truncated)
        }
    }

    func gitRefs(in session: SessionID, _ query: RefsQuery) async throws -> GitRefs {
        try await answer(.gitRefs(session, query)) { box in
            _ = try box.state.session(session)
            guard let refs = box.state.refs, query.repo ?? refs.repo == refs.repo else {
                throw ServiceError.refusal(.repoNotFound)
            }
            return refs
        }
    }

    func device(of session: SessionID) async throws -> Device {
        try await answer(.device(session)) { box in
            _ = try box.state.session(session)
            return box.state.device
        }
    }

    // MARK: Images

    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment {
        let call = SampleCall.uploadAttachment(id, session, bytes: data.count, mediaType: mediaType, original: original)
        return try await answer(call) { box in
            _ = try box.state.session(session)
            if data.count > (original ? AttachmentLimits.originalBytes : AttachmentLimits.modelBytes) {
                throw ServiceError.refusal(.attachmentTooLarge)
            }
            let key = SampleAttachmentKey(id: id, original: original)
            let bytes = AttachmentBytes(data: data, mediaType: mediaType.rawValue)
            if let held = box.state.attachments[key], held != bytes { throw ServiceError.refusal(.operationConflict) }
            box.state.attachments[key] = bytes
            return Attachment(id: id, mediaType: Open(mediaType), bytes: data.count)
        }
    }

    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes {
        try await answer(.attachment(id, session, original: original)) { box in
            _ = try box.state.session(session)
            guard let bytes = box.state.attachments[.init(id: id, original: original)] else {
                throw ServiceError.refusal(.attachmentNotFound)
            }
            return bytes
        }
    }
}

nonisolated extension SampleBox {
    func command(_ id: BackgroundCommandID, in session: SessionID) throws -> BackgroundCommand {
        guard let command = try state.session(session).backgroundCommands.first(where: { $0.id == id }) else {
            throw ServiceError.refusal(.backgroundCommandNotFound)
        }
        return command
    }
}

nonisolated extension BackgroundCommand {
    /// Not ended yet.
    var isOpen: Bool {
        switch state {
        case .starting, .running: true
        default: false
        }
    }
}

nonisolated extension QuestionItem {
    var withoutPreviews: QuestionItem {
        QuestionItem(
            question: question, header: header,
            options: options.map { .init(label: $0.label, description: $0.description, preview: nil) },
            multiSelect: multiSelect)
    }
}

nonisolated extension FileChange {
    var withoutPatch: FileChange {
        FileChange(
            path: path, oldPath: oldPath, status: status, added: added, removed: removed, binary: binary, patch: nil,
            patchTruncated: false)
    }
}

nonisolated extension Sample {
    /// How the server records an answer (`resolveAnswers` in `protocol/src/interaction.ts`): every question answered
    /// once, or the whole request refused.
    static func decision(
        on items: [QuestionItem], _ request: AnswerQuestionRequest, at date: Date
    ) throws -> Question.State {
        guard case .answers(let answers, let globalNote) = request else { return .declined(decidedAt: date) }
        let invalid = ServiceError.refusal(.invalidRequest)
        guard answers.count == items.count else { throw invalid }
        let resolved = try items.enumerated().map { index, item in
            let matching = answers.filter { $0.questionIndex == index }
            guard matching.count == 1, let answer = matching.first else { throw invalid }
            let chosen = Set(answer.optionIndexes)
            let text = answer.text.flatMap { $0.trimmed.isEmpty ? nil : $0 }
            let count = chosen.count + (text == nil ? 0 : 1)
            guard chosen.count == answer.optionIndexes.count, chosen.allSatisfy(item.options.indices.contains),
                (answer.text == nil) == (text == nil), item.multiSelect ? count > 0 : count == 1
            else { throw invalid }
            return ResolvedAnswer(
                questionIndex: index,
                selected: item.options.indices.filter(chosen.contains).map { item.options[$0].label },
                text: text, notes: answer.notes?.trimmed.nonEmpty)
        }
        return .answered(.init(answers: resolved, globalNote: globalNote?.trimmed.nonEmpty, decidedAt: date))
    }
}

nonisolated extension String {
    fileprivate var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    fileprivate var nonEmpty: String? { isEmpty ? nil : self }
}
#endif

#if DEBUG
import Foundation

/// The agent's requests, background commands, files, changes and images.
nonisolated extension SampleService {
    /// The first answer wins, and a repeat gets it back.
    func answerQuestion(
        _ id: QuestionID, in session: SessionID, _ request: AnswerQuestionRequest
    ) async throws -> Question {
        try await answer(.answerQuestion(id, session, request)) { box in
            let questions = try box.state.session(session).questions
            let index = try require(questions.firstIndex { $0.id == id }, else: .questionNotFound)
            var question = questions[index]
            guard question.state == .pending else { return question }
            question.state = try Sample.decision(on: question.questions, request)
            // A decided question drops its option previews.
            for item in question.questions.indices {
                for option in question.questions[item].options.indices {
                    question.questions[item].options[option].preview = nil
                }
            }
            try box.change(session) { $0.questions[index] = question }
            return question
        }
    }

    /// A value goes into the session's environment as a network secret, and is then forgotten.
    func answerSecretRequest(
        _ id: SecretRequestID, in session: SessionID, _ request: AnswerSecretRequest
    ) async throws -> SecretRequest {
        let value: String? = if case .provide(let value) = request { value } else { nil }
        let isDeclined = request == .decline
        let call = SampleCall.answerSecretRequest(
            id, session, isDeclined: isDeclined, valueLength: value?.count ?? 0)
        return try await answer(call) { box in
            let requests = try box.state.session(session).secretRequests
            let index = try require(requests.firstIndex { $0.id == id }, else: .secretRequestNotFound)
            var secret = requests[index]
            guard secret.state.known == .pending else { return secret }
            if !isDeclined {
                try require((value == nil) == (secret.saved == true), else: .invalidRequest)
                _ = try box.saveNetworkSecret(secret.name, in: secret.environment, value: value, hosts: secret.hosts)
            }
            secret.state = Open(isDeclined ? .declined : .provided)
            try box.change(session) { $0.secretRequests[index] = secret }
            return secret
        }
    }

    // MARK: Background commands

    /// The output in `SampleState.outputs` from the asked byte; a command without one has written nothing.
    func backgroundOutput(
        of command: BackgroundCommandID, in session: SessionID, from offset: Int
    ) async throws -> BackgroundOutput {
        try await answer(.backgroundOutput(command, session, from: offset)) { box in
            let commands = try box.state.session(session).backgroundCommands
            let held = try require(commands.first { $0.id == command }, else: .backgroundCommandNotFound)
            let saved = box.state.outputs[command] ?? Sample.backgroundOutput("", command: held)
            let start = min(max(offset, saved.offset), saved.offset + saved.text.utf8.count)
            return BackgroundOutput(
                command: held, live: held.isOpen && saved.live, offset: start,
                text: String(decoding: saved.text.utf8.dropFirst(start - saved.offset), as: UTF8.self))
        }
    }

    /// A running command ends as stopped by the user. With the sandbox asleep it only reads `stopping`.
    func stopBackgroundCommand(
        _ command: BackgroundCommandID, in session: SessionID
    ) async throws -> BackgroundCommand {
        try await answer(.stopBackgroundCommand(command, session)) { box in
            let chat = try box.state.session(session)
            let index = try require(
                chat.backgroundCommands.firstIndex { $0.id == command }, else: .backgroundCommandNotFound)
            var stopped = chat.backgroundCommands[index]
            guard stopped.isOpen else { return stopped }
            if chat.workspace.state.known == .running {
                stopped.state = Sample.exited(code: 143, termination: .stopped, at: box.now)
                stopped.checkedAt = box.now
            } else {
                stopped.state = .running(stopping: true)
            }
            try box.change(session) { $0.backgroundCommands[index] = stopped }
            return stopped
        }
    }

    // MARK: Files and changes

    func files(in session: SessionID, path: String) async throws -> DirectoryListing {
        try await answer(.files(session, path: path)) { box in
            _ = try box.state.session(session)
            return try require(box.state.directories[path], else: .pathNotFound)
        }
    }

    func searchFiles(in session: SessionID, for query: String) async throws -> FileSearchResult {
        try await answer(.searchFiles(session, query)) { box in
            _ = try box.state.session(session)
            let matches = box.state.directories.values.flatMap(\.entries)
                .filter { $0.name.localizedCaseInsensitiveContains(query) }
                .sorted { ($0.path.count, $0.path) < ($1.path.count, $1.path) }
            return FileSearchResult(
                query: query, matches: Array(matches.prefix(FileLimits.matches)),
                truncated: matches.count > FileLimits.matches)
        }
    }

    func fileContent(in session: SessionID, path: String) async throws -> FileContent {
        try await answer(.fileContent(session, path: path)) { box in
            _ = try box.state.session(session)
            return try require(box.state.files[path], else: .pathNotFound)
        }
    }

    /// `SampleState.changes` under the asked scope, without patches when they weren't asked for.
    func changes(in session: SessionID, _ query: ChangesQuery) async throws -> Changes {
        try await answer(.changes(session, query)) { box in
            _ = try box.state.session(session)
            var changes = try require(box.state.changes, else: .repoNotFound)
            try require(query.repo ?? changes.repo == changes.repo, else: .repoNotFound)
            changes.scope =
                switch query.scope {
                case .branch: Open(.branch)
                case .uncommitted: Open(.uncommitted)
                case .commit: Open(.commit)
                }
            if !query.patches {
                for index in changes.files.indices {
                    changes.files[index].patch = nil
                    changes.files[index].patchTruncated = false
                }
            }
            return changes
        }
    }

    func gitRefs(in session: SessionID, repo: String?) async throws -> GitRefs {
        try await answer(.gitRefs(session, repo: repo)) { box in
            _ = try box.state.session(session)
            let refs = try require(box.state.refs, else: .repoNotFound)
            try require(repo ?? refs.repo == refs.repo, else: .repoNotFound)
            return refs
        }
    }

    // MARK: Images

    func uploadAttachment(
        _ id: AttachmentID, in session: SessionID, data: Data, mediaType: ImageMediaType, original: Bool
    ) async throws -> Attachment {
        let call = SampleCall.uploadAttachment(id, session, bytes: data.count, mediaType: mediaType, original: original)
        return try await answer(call) { box in
            _ = try box.state.session(session)
            let limit = original ? AttachmentLimits.originalBytes : AttachmentLimits.modelBytes
            try require(data.count <= limit, else: .attachmentTooLarge)
            let key = SampleAttachmentKey(id: id, original: original)
            let bytes = AttachmentBytes(data: data, mediaType: mediaType.rawValue)
            try require(box.state.attachments[key, default: bytes] == bytes, else: .operationConflict)
            box.state.attachments[key] = bytes
            return Attachment(id: id, mediaType: Open(mediaType), bytes: data.count)
        }
    }

    func attachment(_ id: AttachmentID, in session: SessionID, original: Bool) async throws -> AttachmentBytes {
        try await answer(.attachment(id, session, original: original)) { box in
            _ = try box.state.session(session)
            return try require(box.state.attachments[.init(id: id, original: original)], else: .attachmentNotFound)
        }
    }
}

nonisolated extension Sample {
    /// How the server records an answer (`resolveAnswers` in `protocol/src/interaction.ts`): every question answered
    /// once, or the whole request refused.
    static func decision(on items: [QuestionItem], _ request: AnswerQuestionRequest) throws -> Question.State {
        guard case .answers(let given, let globalNote) = request else { return .declined }
        let answers = given.sorted { $0.questionIndex < $1.questionIndex }
        try require(answers.map(\.questionIndex) == Array(items.indices), else: .invalidRequest)
        let resolved = try zip(items, answers).map { item, answer in
            let chosen = Set(answer.optionIndexes).sorted()
            let count = chosen.count + (answer.text == nil ? 0 : 1)
            let isWhole =
                chosen.count == answer.optionIndexes.count && chosen.allSatisfy(item.options.indices.contains)
                && answer.text?.isBlank != true && (item.multiSelect ? count > 0 : count == 1)
            try require(isWhole, else: .invalidRequest)
            return ResolvedAnswer(
                questionIndex: answer.questionIndex, selected: chosen.map { item.options[$0].label },
                text: answer.text, notes: answer.notes?.trimmedOrNil)
        }
        return .answered(.init(answers: resolved, globalNote: globalNote?.trimmedOrNil))
    }
}
#endif

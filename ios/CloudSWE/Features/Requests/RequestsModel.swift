import Foundation
import Observation

/// One pending request waiting on the user inside a chat: either a question or a secret request.
nonisolated enum PendingRequestItem: Hashable, Sendable, Identifiable {
    case question(Question)
    case secret(SecretRequest)

    var id: String {
        switch self {
        case .question(let question): "q:\(question.id.rawValue)"
        case .secret(let secret): "s:\(secret.id.rawValue)"
        }
    }

    var createdAt: Date {
        switch self {
        case .question(let question): question.createdAt
        case .secret(let secret): secret.createdAt
        }
    }

    /// The request's own ID, the one an inbox card and `Navigator.focusedRequest` name it by.
    var requestID: String {
        switch self {
        case .question(let question): question.id.rawValue
        case .secret(let secret): secret.id.rawValue
        }
    }
}

/// Draft state for a single item within a `Question`.
nonisolated struct QuestionItemDraft: Hashable, Sendable {
    var selectedOptionIndexes: Set<Int> = []
    var customText: String = ""
    var notes: String = ""

    var trimmedCustomText: String? {
        let trimmed = customText.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    var trimmedNotes: String? {
        let trimmed = notes.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    func isValid(for item: QuestionItem) -> Bool {
        validationProblem(for: item) == nil
    }

    func validationProblem(for item: QuestionItem) -> String? {
        let validOptions = selectedOptionIndexes.filter { item.options.indices.contains($0) }
        let hasText = trimmedCustomText != nil
        if customText.utf16.count > QuestionLimits.answer {
            return "Answer must be \(QuestionLimits.answer) characters or fewer."
        }
        if notes.utf16.count > QuestionLimits.note {
            return "Note must be \(QuestionLimits.note) characters or fewer."
        }
        let count = validOptions.count + (hasText ? 1 : 0)
        if item.multiSelect {
            return count > 0 ? nil : "Choose an option or type an answer."
        }
        return count == 1 ? nil : "Choose one option or type an answer."
    }

    func answerItem(at index: Int, for item: QuestionItem) -> AnswerItem? {
        guard validationProblem(for: item) == nil else { return nil }
        let validIndexes = selectedOptionIndexes.filter { item.options.indices.contains($0) }.sorted()
        return AnswerItem(
            questionIndex: index,
            optionIndexes: validIndexes,
            text: trimmedCustomText,
            notes: trimmedNotes
        )
    }
}

/// Draft state for all items of one `Question`.
nonisolated struct QuestionDraft: Hashable, Sendable {
    var pageIndex: Int = 0
    var items: [QuestionItemDraft]
    var globalNote: String = ""
    var isNotesExpanded: Bool = false

    init(questionCount: Int) {
        self.items = Array(repeating: QuestionItemDraft(), count: max(1, questionCount))
    }

    mutating func syncCount(_ count: Int) {
        let target = max(1, count)
        if items.count < target {
            items.append(contentsOf: Array(repeating: QuestionItemDraft(), count: target - items.count))
        } else if items.count > target {
            items = Array(items.prefix(target))
        }
        pageIndex = min(max(0, pageIndex), target - 1)
    }

    mutating func toggleOption(_ optionIndex: Int, for item: QuestionItem, at questionIndex: Int) {
        guard items.indices.contains(questionIndex), item.options.indices.contains(optionIndex) else { return }
        if item.multiSelect {
            if items[questionIndex].selectedOptionIndexes.contains(optionIndex) {
                items[questionIndex].selectedOptionIndexes.remove(optionIndex)
            } else {
                items[questionIndex].selectedOptionIndexes.insert(optionIndex)
            }
        } else {
            items[questionIndex].selectedOptionIndexes = [optionIndex]
            items[questionIndex].customText = ""
        }
    }

    mutating func setCustomText(_ text: String, for item: QuestionItem, at questionIndex: Int) {
        guard items.indices.contains(questionIndex) else { return }
        items[questionIndex].customText = text
        if !item.multiSelect && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items[questionIndex].selectedOptionIndexes.removeAll()
        }
    }

    func firstUnansweredIndex(for question: Question) -> Int? {
        question.questions.indices.first { index in
            guard items.indices.contains(index) else { return true }
            return !items[index].isValid(for: question.questions[index])
        }
    }

    func allValid(for question: Question) -> Bool {
        guard !question.questions.isEmpty else { return false }
        if globalNote.utf16.count > QuestionLimits.note { return false }
        return firstUnansweredIndex(for: question) == nil
    }

    func buildRequest(for question: Question) -> AnswerQuestionRequest? {
        guard allValid(for: question) else { return nil }
        var built: [AnswerItem] = []
        built.reserveCapacity(question.questions.count)
        for (index, item) in question.questions.enumerated() {
            guard items.indices.contains(index),
                  let answer = items[index].answerItem(at: index, for: item)
            else { return nil }
            built.append(answer)
        }
        let trimmedGlobal = globalNote.trimmingCharacters(in: .whitespacesAndNewlines)
        return .answers(built, globalNote: trimmedGlobal.isEmpty ? nil : trimmedGlobal)
    }
}

/// Ephemeral draft state for one `SecretRequest`. The secret `value` is never persisted, never sent through the
/// outbox, and wiped as soon as submission finishes or the request is dismissed.
nonisolated struct SecretDraft: Hashable, Sendable {
    struct HostEditor: Hashable, Sendable {
        var text: String = ""
        var error: String?
    }

    var value: String = ""
    var hosts: [String]
    var hostEditor: HostEditor?

    init(hosts: [String]) {
        self.hosts = hosts
    }

    var isAddingHost: Bool { hostEditor != nil }
    var hostInputError: String? { hostEditor?.error }

    mutating func removeHost(_ host: String) {
        hosts.removeAll { $0 == host }
        hostEditor?.error = nil
    }

    @discardableResult
    mutating func commitNewHost() -> Bool {
        guard var editor = hostEditor else { return false }
        let trimmed = editor.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = RequestHostRules.newHostProblem(trimmed, existing: hosts) {
            editor.error = problem
            hostEditor = editor
            return false
        }
        hosts.append(trimmed)
        hostEditor = nil
        return true
    }

    var validationProblem: String? {
        RequestHostRules.hostsProblem(hosts) ?? RequestHostRules.secretValueProblem(value)
    }

    var canSave: Bool {
        validationProblem == nil
    }

    mutating func wipeValue() {
        value = ""
    }
}

/// In-flight or failed submission status for one request card.
nonisolated enum RequestSubmission: Hashable, Sendable {
    enum Action: Hashable, Sendable {
        case answer
        case save
        case decline
    }

    case idle
    case sending(Action, waitingForConnection: Bool = false)
    case failed(String)

    var isSending: Bool {
        if case .sending = self { return true }
        return false
    }

    func isSending(_ action: Action) -> Bool {
        if case .sending(action, _) = self { return true }
        return false
    }

    var isWaitingForConnection: Bool {
        if case .sending(_, let waiting) = self { return waiting }
        return false
    }

    var errorMessage: String? {
        if case .failed(let message) = self { return message }
        return nil
    }
}

/// Manages drafts, host editing, validation, and single-flight submission for a session's docked requests.
///
/// An answer that gets no reply (no connection, a timeout, an unconfirmed 503) is sent again with the same body until
/// the server answers: both routes are idempotent by request, so a repeat returns the first answer. Any other error
/// stops the send and is shown. A secret's value lives only in its draft and in the call that carries it.
@Observable
final class RequestsModel {
    private(set) var sessionID: SessionID
    private let service: any CloudService
    /// Called with the request's own ID once the server has taken its answer or decline.
    private let onResolved: ((String) -> Void)?
    private let sleep: @Sendable (Duration) async throws -> Void

    private var questionDrafts: [QuestionID: QuestionDraft] = [:]
    private var secretDrafts: [SecretRequestID: SecretDraft] = [:]
    private var submissions: [String: RequestSubmission] = [:]
    private var resolvedQuestionIDs: Set<QuestionID> = []
    private var resolvedSecretIDs: Set<SecretRequestID> = []

    /// The sends in flight by request key, so deallocation cancels them cleanly.
    @ObservationIgnored nonisolated(unsafe) private var tasks: [String: Task<Void, Never>] = [:]

    init(
        sessionID: SessionID,
        service: any CloudService,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onResolved: ((String) -> Void)? = nil
    ) {
        self.sessionID = sessionID
        self.service = service
        self.sleep = sleep
        self.onResolved = onResolved
    }

    deinit {
        for task in tasks.values { task.cancel() }
    }

    /// Pending items from the session, oldest first, excluding any already answered or declined locally. The request
    /// named by `focus` (an inbox card's) goes first when it is still pending.
    func pendingItems(questions: [Question], secretRequests: [SecretRequest], focus: String? = nil) -> [PendingRequestItem] {
        let openQuestions = questions
            .filter { $0.state == .pending && !resolvedQuestionIDs.contains($0.id) }
            .map(PendingRequestItem.question)
        let openSecrets = secretRequests
            .filter { $0.state.isPending && !resolvedSecretIDs.contains($0.id) }
            .map(PendingRequestItem.secret)
        var items = (openQuestions + openSecrets).sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        if let focus, let index = items.firstIndex(where: { $0.requestID == focus }), index != 0 {
            items.insert(items.remove(at: index), at: 0)
        }
        return items
    }

    /// Drops stale drafts, cancels stale retries, and wipes any held secret value when requests leave the session or the session changes.
    func sync(sessionID: SessionID, questions: [Question], secretRequests: [SecretRequest]) {
        if sessionID != self.sessionID {
            cancelAll()
            wipeAllSecrets()
            questionDrafts.removeAll()
            secretDrafts.removeAll()
            submissions.removeAll()
            resolvedQuestionIDs.removeAll()
            resolvedSecretIDs.removeAll()
            self.sessionID = sessionID
        }

        let liveQuestionIDs = Set(questions.filter { $0.state == .pending }.map(\.id))
        let liveSecretIDs = Set(secretRequests.filter { $0.state.isPending }.map(\.id))
        let liveKeys = Set(liveQuestionIDs.map { "q:\($0.rawValue)" })
            .union(liveSecretIDs.map { "s:\($0.rawValue)" })

        for key in Array(tasks.keys) where !liveKeys.contains(key) {
            tasks.removeValue(forKey: key)?.cancel()
        }
        for key in Array(submissions.keys) where !liveKeys.contains(key) {
            submissions.removeValue(forKey: key)
        }
        for id in Array(questionDrafts.keys) where !liveQuestionIDs.contains(id) {
            questionDrafts.removeValue(forKey: id)
        }
        for id in Array(secretDrafts.keys) where !liveSecretIDs.contains(id) {
            secretDrafts[id]?.wipeValue()
            secretDrafts.removeValue(forKey: id)
        }

        resolvedQuestionIDs.formIntersection(liveQuestionIDs)
        resolvedSecretIDs.formIntersection(liveSecretIDs)
    }

    func wipeAllSecrets() {
        for id in secretDrafts.keys {
            secretDrafts[id]?.wipeValue()
        }
    }

    /// The chat's request card has left the screen: no typed secret outlives it, and no secret is still on its way.
    /// A save the server never got stays open, and the card asks for the value again. A decline carries no value, so
    /// it keeps going: the model is shared with the Inbox, where the person may have started it.
    func leave() {
        for (key, task) in tasks where key.hasPrefix("s:") && (submissions[key]?.isSending(.save) ?? false) {
            task.cancel()
        }
        wipeAllSecrets()
    }

    private func cancelAll() {
        for task in tasks.values { task.cancel() }
        tasks.removeAll()
    }

    // MARK: - Question Draft Access

    func questionDraft(for question: Question) -> QuestionDraft {
        var draft = questionDrafts[question.id] ?? QuestionDraft(questionCount: question.questions.count)
        draft.syncCount(question.questions.count)
        return draft
    }

    func updateQuestionDraft(for question: Question, _ edit: (inout QuestionDraft) -> Void) {
        var draft = questionDraft(for: question)
        edit(&draft)
        draft.syncCount(question.questions.count)
        questionDrafts[question.id] = draft
        clearFailure(forKey: "q:\(question.id.rawValue)")
    }

    // MARK: - Secret Draft Access

    func secretDraft(for request: SecretRequest) -> SecretDraft {
        secretDrafts[request.id] ?? SecretDraft(hosts: request.hosts)
    }

    func updateSecretDraft(for request: SecretRequest, _ edit: (inout SecretDraft) -> Void) {
        var draft = secretDraft(for: request)
        edit(&draft)
        secretDrafts[request.id] = draft
        clearFailure(forKey: "s:\(request.id.rawValue)")
    }

    // MARK: - Submission State

    func submission(for questionID: QuestionID) -> RequestSubmission {
        submissions["q:\(questionID.rawValue)"] ?? .idle
    }

    func submission(for secretID: SecretRequestID) -> RequestSubmission {
        submissions["s:\(secretID.rawValue)"] ?? .idle
    }

    /// The last try got no answer and the same send is on its way again.
    func isWaitingForConnection(_ questionID: QuestionID) -> Bool {
        submission(for: questionID).isWaitingForConnection
    }

    func isWaitingForConnection(_ secretID: SecretRequestID) -> Bool {
        submission(for: secretID).isWaitingForConnection
    }

    private func clearFailure(forKey key: String) {
        if case .failed = submissions[key] {
            submissions[key] = .idle
        }
    }

    // MARK: - Actions

    /// Submits the current draft's answers for `question`. Ignores repeat taps while already sending.
    @discardableResult
    func submitQuestion(_ question: Question) -> Task<Void, Never>? {
        guard let payload = questionDraft(for: question).buildRequest(for: question) else { return nil }
        return send(key: "q:\(question.id.rawValue)", action: .answer, requestID: question.id.rawValue) {
            [id = question.id] service, session in
            _ = try await service.answerQuestion(id, in: session, payload)
        } resolved: { model in
            model.resolvedQuestionIDs.insert(question.id)
            model.questionDrafts.removeValue(forKey: question.id)
        }
    }

    /// Declines `question`. Ignores repeat taps while already sending.
    @discardableResult
    func declineQuestion(_ question: Question) -> Task<Void, Never>? {
        send(key: "q:\(question.id.rawValue)", action: .decline, requestID: question.id.rawValue) {
            [id = question.id] service, session in
            _ = try await service.answerQuestion(id, in: session, .decline)
        } resolved: { model in
            model.resolvedQuestionIDs.insert(question.id)
            model.questionDrafts.removeValue(forKey: question.id)
        }
    }

    /// Saves the secret straight to the server (never through the outbox) and wipes the local value on success.
    /// A send with no answer goes again with the same value; any other error leaves the draft for another try.
    @discardableResult
    func saveSecret(_ request: SecretRequest) -> Task<Void, Never>? {
        let draft = secretDraft(for: request)
        guard draft.canSave else { return nil }
        let value = draft.value
        let hosts = draft.hosts
        return send(key: "s:\(request.id.rawValue)", action: .save, requestID: request.id.rawValue) {
            [id = request.id] service, session in
            _ = try await service.answerSecretRequest(id, in: session, .provide(value: value, hosts: hosts))
        } resolved: { model in
            model.secretDrafts[request.id]?.wipeValue()
            model.secretDrafts.removeValue(forKey: request.id)
            model.resolvedSecretIDs.insert(request.id)
        }
    }

    /// Declines `request` and immediately wipes any typed secret value.
    @discardableResult
    func declineSecret(_ request: SecretRequest) -> Task<Void, Never>? {
        let key = "s:\(request.id.rawValue)"
        guard !(submissions[key]?.isSending ?? false) else { return nil }
        secretDrafts[request.id]?.wipeValue()
        return send(key: key, action: .decline, requestID: request.id.rawValue) {
            [id = request.id] service, session in
            _ = try await service.answerSecretRequest(id, in: session, .decline)
        } resolved: { model in
            model.secretDrafts.removeValue(forKey: request.id)
            model.resolvedSecretIDs.insert(request.id)
        }
    }

    /// The one send every action goes through. `call` is built once and repeated unchanged while it gets no answer.
    private func send(
        key: String,
        action: RequestSubmission.Action,
        requestID: String,
        call: @escaping @Sendable (any CloudService, SessionID) async throws -> Void,
        resolved: @escaping @MainActor (RequestsModel) -> Void
    ) -> Task<Void, Never>? {
        guard !(submissions[key]?.isSending ?? false) else { return nil }
        submissions[key] = .sending(action)
        let session = sessionID
        let service = service
        let sleep = sleep
        let task = Task { [weak self] in
            var attempt = 0
            while true {
                do {
                    try await call(service, session)
                    guard let self, self.sessionID == session else { return }
                    self.finish(key)
                    resolved(self)
                    self.onResolved?(requestID)
                    return
                } catch {
                    guard let self, self.sessionID == session else { return }
                    if error is CancellationError {
                        self.finish(key)
                        self.submissions[key] = .idle
                        return
                    }
                    let failure = ServiceError(thrown: error)
                    guard failure.isUnanswered else {
                        self.finish(key)
                        self.submissions[key] = .failed(RequestErrorText.message(for: failure))
                        return
                    }
                    self.submissions[key] = .sending(action, waitingForConnection: true)
                    do {
                        try await sleep(retryDelay(afterAttempt: attempt))
                    } catch {
                        self.finish(key)
                        self.submissions[key] = .idle
                        return
                    }
                    attempt += 1
                }
            }
        }
        tasks[key] = task
        return task
    }

    /// A send is over: it no longer waits, and its task is forgotten. The caller sets what the card shows next.
    private func finish(_ key: String) {
        tasks.removeValue(forKey: key)
        submissions.removeValue(forKey: key)
    }
}

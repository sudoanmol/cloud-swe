import Foundation
import Observation

/// What is typed and picked for one part of a `Question`.
nonisolated struct QuestionItemDraft: Hashable, Sendable {
    var selectedOptionIndexes: Set<Int> = []
    var customText = ""
    var notes = ""

    /// Typed text too long to send, in the words the card shows under its field.
    var answerProblem: String? { Self.problem("Answer", customText, limit: QuestionLimits.answer) }
    var noteProblem: String? { Self.noteProblem(notes) }

    static func noteProblem(_ note: String) -> String? { problem("Note", note, limit: QuestionLimits.note) }

    private static func problem(_ name: String, _ text: String, limit: Int) -> String? {
        text.utf16.count > limit ? "\(name) must be \(limit) characters or fewer." : nil
    }

    func isValid(for item: QuestionItem) -> Bool {
        guard answerProblem == nil, noteProblem == nil else { return false }
        let count = selectedOptionIndexes.count + (customText.trimmedOrNil == nil ? 0 : 1)
        return item.multiSelect ? count > 0 : count == 1
    }
}

/// What is typed and picked for all parts of one `Question`.
nonisolated struct QuestionDraft: Hashable, Sendable {
    var pageIndex = 0
    var items: [QuestionItemDraft]
    var globalNote = ""
    var isNotesExpanded = false

    init(questionCount: Int) {
        items = Array(repeating: QuestionItemDraft(), count: questionCount)
    }

    mutating func toggleOption(_ optionIndex: Int, for item: QuestionItem, at questionIndex: Int) {
        if item.multiSelect {
            items[questionIndex].selectedOptionIndexes.formSymmetricDifference([optionIndex])
        } else {
            items[questionIndex].selectedOptionIndexes = [optionIndex]
            items[questionIndex].customText = ""
        }
    }

    mutating func setCustomText(_ text: String, for item: QuestionItem, at questionIndex: Int) {
        items[questionIndex].customText = text
        if !item.multiSelect, text.trimmedOrNil != nil {
            items[questionIndex].selectedOptionIndexes = []
        }
    }

    func firstUnansweredIndex(for question: Question) -> Int? {
        zip(items, question.questions).enumerated().first { !$0.element.0.isValid(for: $0.element.1) }?.offset
    }

    func allValid(for question: Question) -> Bool {
        QuestionItemDraft.noteProblem(globalNote) == nil && firstUnansweredIndex(for: question) == nil
    }

    func buildRequest(for question: Question) -> AnswerQuestionRequest? {
        guard allValid(for: question) else { return nil }
        let answers = items.enumerated().map { index, item in
            AnswerItem(
                questionIndex: index, optionIndexes: item.selectedOptionIndexes.sorted(),
                text: item.customText.trimmedOrNil, notes: item.notes.trimmedOrNil)
        }
        return .answers(answers, globalNote: globalNote.trimmedOrNil)
    }
}

/// Where one request's answer is.
nonisolated enum RequestSubmission: Hashable, Sendable {
    enum Action: Hashable, Sendable {
        case answer
        case save
        case allow
        case decline
    }

    case idle
    case sending(Action)
    case failed(String)

    var isSending: Bool {
        if case .sending = self { true } else { false }
    }

    var errorMessage: String? {
        if case .failed(let message) = self { message } else { nil }
    }
}

/// The drafts and the sends of one chat's open requests, all held by the request's own ID.
///
/// An answer that gets no reply (no connection, a timeout, an unconfirmed 503) is sent again with the same body until
/// the server answers: both routes are idempotent by request, so a repeat returns the first answer. Any other error
/// stops the send and is shown.
@Observable
final class RequestsModel {
    private let sessionID: SessionID
    private let service: any CloudService
    /// Called with the request's ID once the server has taken its answer or decline.
    private let onResolved: (String) -> Void
    private let sleep: @Sendable (Duration) async throws -> Void

    private var questionDrafts: [String: QuestionDraft] = [:]
    /// The keys typed for secret requests. Never persisted, never sent through the outbox, and wiped as soon as the
    /// send finishes or the request is dismissed.
    private var secretValues: [String: String] = [:]
    private var submissions: [String: RequestSubmission] = [:]
    /// Sends that are on their way again because the last try got no answer.
    private var waiting: Set<String> = []
    /// Taken by the server, and still pending in the session the app holds.
    private var resolved: Set<String> = []

    @ObservationIgnored nonisolated(unsafe) private var tasks: [String: Task<Void, Never>] = [:]

    init(
        sessionID: SessionID,
        service: any CloudService,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onResolved: @escaping (String) -> Void = { _ in }
    ) {
        self.sessionID = sessionID
        self.service = service
        self.sleep = sleep
        self.onResolved = onResolved
    }

    deinit {
        for task in tasks.values { task.cancel() }
    }

    /// What still waits on the person, oldest first, without what was answered or declined here. The request named by
    /// `focus` (an inbox card's) goes first when it is still pending.
    func pendingItems(in session: Session, focus: String? = nil) -> [InboxItem.Request] {
        session.pendingRequests
            .filter { !resolved.contains($0.id) }
            .sorted { ($0.id == focus ? 0 : 1, $0.createdAt, $0.id) < ($1.id == focus ? 0 : 1, $1.createdAt, $1.id) }
    }

    /// Forgets the requests that are no longer pending in the session, and any key typed for one.
    func sync(with session: Session) {
        let open = Set(session.pendingRequests.map(\.id))
        for id in Set(questionDrafts.keys).union(secretValues.keys).subtracting(open) {
            questionDrafts[id] = nil
            secretValues[id] = nil
            submissions[id] = nil
        }
        resolved.formIntersection(open)
    }

    /// The chat's request card has left the screen: no typed secret outlives it, and no secret is still on its way.
    /// A save the server never got stays open, and the card asks for the value again. An allow or a decline carries no
    /// value, so it keeps going: the model is shared with the Inbox, where the person may have started it.
    func leave() {
        for (id, task) in tasks where submissions[id] == .sending(.save) { task.cancel() }
        secretValues = [:]
    }

    // MARK: Drafts

    func questionDraft(for question: Question) -> QuestionDraft {
        questionDrafts[question.id.rawValue] ?? QuestionDraft(questionCount: question.questions.count)
    }

    func updateQuestionDraft(for question: Question, _ edit: (inout QuestionDraft) -> Void) {
        var draft = questionDraft(for: question)
        edit(&draft)
        questionDrafts[question.id.rawValue] = draft
        clearFailure(question.id.rawValue)
    }

    func secretValue(for request: SecretRequest) -> String {
        secretValues[request.id.rawValue] ?? ""
    }

    func setSecretValue(_ value: String, for request: SecretRequest) {
        secretValues[request.id.rawValue] = value
        clearFailure(request.id.rawValue)
    }

    private func clearFailure(_ id: String) {
        if submissions[id]?.errorMessage != nil { submissions[id] = nil }
    }

    // MARK: Sends

    func submission<Tag>(for id: Identifier<Tag>) -> RequestSubmission {
        submissions[id.rawValue] ?? .idle
    }

    /// The last try got no answer and the same send is on its way again.
    func isWaitingForConnection<Tag>(_ id: Identifier<Tag>) -> Bool {
        waiting.contains(id.rawValue)
    }

    // Each returns nil when it sent nothing: the draft isn't ready, or an answer is already on its way.

    @discardableResult
    func submitQuestion(_ question: Question) -> Task<Void, Never>? {
        guard let answers = questionDraft(for: question).buildRequest(for: question) else { return nil }
        return send(.answer, for: question.id) { try await $0.answerQuestion(question.id, in: $1, answers) }
    }

    @discardableResult
    func declineQuestion(_ question: Question) -> Task<Void, Never>? {
        send(.decline, for: question.id) { try await $0.answerQuestion(question.id, in: $1, .decline) }
    }

    /// Sends the typed key, or allows the one the environment already holds.
    @discardableResult
    func saveSecret(_ request: SecretRequest) -> Task<Void, Never>? {
        if request.saved == true {
            return send(.allow, for: request.id) { try await $0.answerSecretRequest(request.id, in: $1, .allow) }
        }
        let value = secretValue(for: request)
        guard EnvironmentRules.secretValueProblem(value) == nil else { return nil }
        return send(.save, for: request.id) {
            try await $0.answerSecretRequest(request.id, in: $1, .provide(value: value))
        }
    }

    /// Wipes the typed key at once, whatever becomes of the decline.
    @discardableResult
    func declineSecret(_ request: SecretRequest) -> Task<Void, Never>? {
        let task = send(.decline, for: request.id) {
            try await $0.answerSecretRequest(request.id, in: $1, .decline)
        }
        if task != nil { secretValues[request.id.rawValue] = nil }
        return task
    }

    /// The one send every action goes through. `call` is built once and repeated unchanged while it gets no answer.
    private func send<Tag, Answer>(
        _ action: RequestSubmission.Action, for request: Identifier<Tag>,
        call: @escaping @Sendable (any CloudService, SessionID) async throws -> Answer
    ) -> Task<Void, Never>? {
        let id = request.rawValue
        guard submissions[id]?.isSending != true else { return nil }
        submissions[id] = .sending(action)
        let task = Task { [weak self, service, sessionID, sleep] in
            var attempt = 0
            while true {
                do {
                    _ = try await call(service, sessionID)
                    self?.finish(id)
                    self?.resolve(id)
                    return
                } catch let error as ServiceError where error.isUnanswered {
                    self?.waiting.insert(id)
                    guard (try? await sleep(retryDelay(afterAttempt: attempt))) != nil else {
                        self?.finish(id)
                        return
                    }
                    attempt += 1
                } catch {
                    self?.finish(id)
                    if !(error is CancellationError) {
                        self?.submissions[id] = .failed(ServiceError(thrown: error).sentence)
                    }
                    return
                }
            }
        }
        tasks[id] = task
        return task
    }

    private func finish(_ id: String) {
        waiting.remove(id)
        tasks[id] = nil
        submissions[id] = nil
    }

    private func resolve(_ id: String) {
        questionDrafts[id] = nil
        secretValues[id] = nil
        resolved.insert(id)
        onResolved(id)
    }
}

import Foundation
import Testing

@testable import CloudSWE

@Suite("RequestHostRules")
struct RequestHostRulesTests {
    @Test(arguments: ["api.stripe.com", "sentry.io", "us.sentry.io", "a-b.example.co.uk", "v2.api-1.test.dev"])
    func validHostsPass(_ host: String) {
        #expect(RequestHostRules.singleHostProblem(host) == nil)
        #expect(RequestHostRules.hostsProblem([host]) == nil)
    }

    @Test(arguments: [
        "", "API.stripe.com", "localhost", "api.localhost", "127.0.0.1", "10.0.0.1",
        "api.stripe.com:443", "https://api.stripe.com", "*.stripe.com", "-bad.example.com",
        "bad-.example.com", "singlelabel", "bad..example.com", "has space.com",
    ])
    func invalidHostsAreRefused(_ host: String) {
        #expect(RequestHostRules.singleHostProblem(host) != nil)
        #expect(RequestHostRules.hostsProblem([host]) != nil)
    }

    @Test(arguments: Array(EnvironmentLimits.excludedHosts))
    func excludedHostsAreRefused(_ host: String) {
        #expect(RequestHostRules.singleHostProblem(host) != nil)
        #expect(RequestHostRules.newHostProblem(host, existing: ["api.stripe.com"]) != nil)
    }

    @Test func hostListEnforcesNonEmptyUniqueAndCap() {
        #expect(RequestHostRules.hostsProblem([]) != nil)
        #expect(RequestHostRules.hostsProblem(["api.stripe.com", "api.stripe.com"]) != nil)

        let ten = (1...EnvironmentLimits.hosts).map { "h\($0).example.com" }
        #expect(RequestHostRules.hostsProblem(ten) == nil)
        #expect(RequestHostRules.newHostProblem("extra.example.com", existing: ten) != nil)
        #expect(RequestHostRules.hostsProblem(ten + ["extra.example.com"]) != nil)
    }

    @Test func hostLengthLimitEnforced() {
        let tooLong = String(repeating: "a", count: 250) + ".com"
        #expect(tooLong.utf8.count > EnvironmentLimits.hostLength)
        #expect(RequestHostRules.singleHostProblem(tooLong) != nil)
    }

    @Test func secretValueRules() {
        #expect(RequestHostRules.secretValueProblem("test-value-123") == nil)
        #expect(RequestHostRules.secretValueProblem("") != nil)
        #expect(RequestHostRules.secretValueProblem("line1\nline2") != nil)
        #expect(RequestHostRules.secretValueProblem("line1\rline2") != nil)
        #expect(RequestHostRules.secretValueProblem("null\0byte") != nil)
        #expect(RequestHostRules.secretValueProblem(String(repeating: "a", count: EnvironmentLimits.networkSecretLength)) == nil)
        #expect(RequestHostRules.secretValueProblem(String(repeating: "a", count: EnvironmentLimits.networkSecretLength + 1)) != nil)
    }
}

@Suite("QuestionDraft")
struct QuestionDraftTests {
    @Test func singleSelectSwapsBetweenOptionAndCustomText() {
        let question = Sample.question(items: [Sample.questionItem()])
        let item = question.questions[0]
        var draft = QuestionDraft(questionCount: 1)

        #expect(!draft.allValid(for: question))

        draft.toggleOption(0, for: item, at: 0)
        #expect(draft.items[0].selectedOptionIndexes == [0])
        #expect(draft.allValid(for: question))

        // Typing custom text clears the radio option.
        draft.setCustomText("Use a custom fake", for: item, at: 0)
        #expect(draft.items[0].selectedOptionIndexes.isEmpty)
        #expect(draft.allValid(for: question))

        // Picking another option clears custom text.
        draft.toggleOption(1, for: item, at: 0)
        #expect(draft.items[0].selectedOptionIndexes == [1])
        #expect(draft.items[0].customText.isEmpty)
    }

    @Test func multiSelectAllowsOptionsAndCustomTextTogether() throws {
        let item = Sample.questionItem(multiSelect: true)
        let question = Sample.question(items: [item])
        var draft = QuestionDraft(questionCount: 1)

        draft.toggleOption(0, for: item, at: 0)
        draft.toggleOption(1, for: item, at: 0)
        draft.setCustomText("And 504", for: item, at: 0)
        draft.items[0].notes = "  Prefer jitter  "

        let request = try #require(draft.buildRequest(for: question))
        #expect(
            request == .answers(
                [AnswerItem(questionIndex: 0, optionIndexes: [0, 1], text: "And 504", notes: "Prefer jitter")],
                globalNote: nil
            )
        )
    }

    @Test func whitespaceOnlyCustomTextDoesNotValidate() {
        let item = Sample.questionItem()
        let question = Sample.question(items: [item])
        var draft = QuestionDraft(questionCount: 1)

        draft.setCustomText("   \n\t ", for: item, at: 0)
        #expect(!draft.allValid(for: question))
        #expect(draft.buildRequest(for: question) == nil)
    }

    @Test func multiQuestionRequiresEveryQuestionAnswered() throws {
        let question = Sample.question()
        var draft = QuestionDraft(questionCount: question.questions.count)

        draft.toggleOption(0, for: question.questions[0], at: 0)
        #expect(!draft.allValid(for: question))
        #expect(draft.firstUnansweredIndex(for: question) == 1)
        #expect(draft.buildRequest(for: question) == nil)

        draft.toggleOption(1, for: question.questions[1], at: 1)
        draft.globalNote = "Keep diff focused"
        #expect(draft.allValid(for: question))

        let request = try #require(draft.buildRequest(for: question))
        #expect(
            request == .answers(
                [
                    AnswerItem(questionIndex: 0, optionIndexes: [0], text: nil, notes: nil),
                    AnswerItem(questionIndex: 1, optionIndexes: [1], text: nil, notes: nil),
                ],
                globalNote: "Keep diff focused"
            )
        )
    }
}

/// The request IDs a model reported as taken.
private final class TakenRequests {
    var ids: [String] = []
}

@Suite("RequestsModel", .timeLimit(.minutes(1)))
struct RequestsModelTests {
    private func makeRig(
        questions: [Question] = [],
        secretRequests: [SecretRequest] = [],
        sleep: @escaping @Sendable (Duration) async throws -> Void = { _ in }
    ) -> (Session, SampleService, RequestsModel) {
        let session = Sample.session(
            title: "Requests test chat",
            run: .running("run-req"),
            questions: questions,
            secretRequests: secretRequests
        )
        let service = SampleService(.inbox)
        service.update { $0.store(session) }
        let model = RequestsModel(sessionID: session.id, service: service, sleep: sleep)
        return (session, service, model)
    }

    @Test func answeringQuestionSubmitsAndMarksResolved() async throws {
        let question = Sample.question()
        let (session, service, model) = makeRig(questions: [question])

        model.updateQuestionDraft(for: question) { draft in
            draft.toggleOption(0, for: question.questions[0], at: 0)
            draft.toggleOption(0, for: question.questions[1], at: 1)
        }

        let task = try #require(model.submitQuestion(question))
        await task.value

        #expect(model.pendingItems(questions: [question], secretRequests: []).isEmpty)
        let updated = try await service.session(session.id)
        let stored = try #require(updated.questions.first(where: { $0.id == question.id }))
        guard case .answered(let answered) = stored.state else {
            Issue.record("Expected question to be answered, got \(stored.state)")
            return
        }
        #expect(answered.answers.count == 2)
        #expect(answered.answers[0].selected == ["node:test mock timers"])
        #expect(answered.answers[1].selected == ["No, replace it"])
    }

    @Test func decliningQuestionSendsDecline() async throws {
        let question = Sample.question()
        let (session, service, model) = makeRig(questions: [question])

        let task = try #require(model.declineQuestion(question))
        await task.value

        #expect(model.pendingItems(questions: [question], secretRequests: []).isEmpty)
        let updated = try await service.session(session.id)
        let stored = try #require(updated.questions.first(where: { $0.id == question.id }))
        guard case .declined = stored.state else {
            Issue.record("Expected question to be declined, got \(stored.state)")
            return
        }
    }

    @Test func repeatTapWhileSendingDoesNotSendTwice() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let (_, service, model) = makeRig(questions: [question])
        let gate = service.holdNext(.answerQuestion)

        model.updateQuestionDraft(for: question) { draft in
            draft.toggleOption(0, for: question.questions[0], at: 0)
        }

        let first = try #require(model.submitQuestion(question))
        #expect(model.submission(for: question.id) == .sending(.answer))

        // Repeat tap and decline tap must be ignored while sending.
        #expect(model.submitQuestion(question) == nil)
        #expect(model.declineQuestion(question) == nil)

        gate.release()
        await first.value

        #expect(service.calls(to: .answerQuestion).count == 1)
    }

    @Test func noAnswerSendsTheSameAnswerAgainUntilTheServerAnswers() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let (_, service, model) = makeRig(questions: [question])
        service.onNext(.answerQuestion, .fail(.noAnswer))
        service.onNext(.answerQuestion, .fail(.noAnswer))

        model.updateQuestionDraft(for: question) { draft in
            draft.toggleOption(0, for: question.questions[0], at: 0)
            draft.items[0].notes = "  keep it short "
        }

        let task = try #require(model.submitQuestion(question))
        await task.value

        let calls = service.calls(to: .answerQuestion)
        #expect(calls.count == 3)
        #expect(Set(calls).count == 1, "every try carries the same answer")
        #expect(model.submission(for: question.id) == .idle)
        #expect(!model.isWaitingForConnection(question.id))
        #expect(model.pendingItems(questions: [question], secretRequests: []).isEmpty)
    }

    @Test func aRefusalStopsTheSendAndShowsTheServersMessage() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let (_, service, model) = makeRig(questions: [question])
        service.onNext(.answerQuestion, .fail(.refusal(.invalidRequest)))
        model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }

        let first = try #require(model.submitQuestion(question))
        await first.value

        #expect(model.submission(for: question.id).errorMessage != nil)
        #expect(service.calls(to: .answerQuestion).count == 1)
        #expect(!model.pendingItems(questions: [question], secretRequests: []).isEmpty)

        // The draft is still there: one more tap sends it.
        let retry = try #require(model.submitQuestion(question))
        await retry.value
        #expect(model.submission(for: question.id) == .idle)
        #expect(model.pendingItems(questions: [question], secretRequests: []).isEmpty)
    }

    @Test func aRepeatAnswerThatTheServerAlreadyHasCountsAsDone() async throws {
        // Another phone answered first: the server returns that answer with 200, and the card goes away.
        let answered = Sample.question(
            items: [Sample.questionItem()],
            state: .declined(decidedAt: Sample.now))
        let pending = Sample.question(id: answered.id, items: [Sample.questionItem()])
        let (_, _, model) = makeRig(questions: [answered])

        model.updateQuestionDraft(for: pending) { $0.toggleOption(0, for: pending.questions[0], at: 0) }
        let task = try #require(model.submitQuestion(pending))
        await task.value

        #expect(model.submission(for: pending.id) == .idle)
        #expect(model.pendingItems(questions: [pending], secretRequests: []).isEmpty)
    }

    @Test func theCardSaysSoWhileASendWaitsForAConnection() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let gate = SampleGate()
        let (_, service, model) = makeRig(questions: [question], sleep: { _ in try await gate.pass() })
        service.onNext(.answerQuestion, .fail(.noAnswer))
        model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }

        let task = try #require(model.submitQuestion(question))
        await gate.arrived()
        #expect(model.isWaitingForConnection(question.id))
        #expect(model.submission(for: question.id) == .sending(.answer, waitingForConnection: true))
        #expect(model.submitQuestion(question) == nil, "a second tap is not a second send")

        gate.release()
        await task.value
        #expect(!model.isWaitingForConnection(question.id))
    }

    @Test func secretRequestSavesWithEditedHostsAndWipesValue() async throws {
        let secret = Sample.secretRequest(hosts: ["api.stripe.com", "evil.example.com"])
        let (session, service, model) = makeRig(secretRequests: [secret])

        model.updateSecretDraft(for: secret) { draft in
            draft.removeHost("evil.example.com")
            draft.hostEditor = SecretDraft.HostEditor(text: "files.stripe.com")
            let added = draft.commitNewHost()
            #expect(added)
            draft.value = "test-placeholder-value"
        }

        let task = try #require(model.saveSecret(secret))
        await task.value

        // Value is wiped and never retained after saving.
        #expect(model.secretDraft(for: secret).value.isEmpty)
        #expect(model.pendingItems(questions: [], secretRequests: [secret]).isEmpty)

        let updated = try await service.session(session.id)
        let stored = try #require(updated.secretRequests.first(where: { $0.id == secret.id }))
        guard case .provided(let confirmedHosts, _) = stored.state else {
            Issue.record("Expected provided secret state, got \(stored.state)")
            return
        }
        #expect(confirmedHosts == ["api.stripe.com", "files.stripe.com"])
    }

    @Test func decliningSecretWipesTypedValueImmediately() async throws {
        let secret = Sample.secretRequest()
        let (session, service, model) = makeRig(secretRequests: [secret])
        let gate = service.holdNext(.answerSecretRequest)

        model.updateSecretDraft(for: secret) { draft in
            draft.value = "typed-before-decline"
        }

        let task = try #require(model.declineSecret(secret))
        // Wiped even before the network round trip completes.
        #expect(model.secretDraft(for: secret).value.isEmpty)

        gate.release()
        await task.value

        let updated = try await service.session(session.id)
        let stored = try #require(updated.secretRequests.first(where: { $0.id == secret.id }))
        guard case .declined = stored.state else {
            Issue.record("Expected declined secret state, got \(stored.state)")
            return
        }
    }

    @Test func secretNoAnswerSendsTheSameValueAgainThenWipesIt() async throws {
        let secret = Sample.secretRequest()
        let (_, service, model) = makeRig(secretRequests: [secret])
        service.onNext(.answerSecretRequest, .fail(.noAnswer))

        model.updateSecretDraft(for: secret) { draft in
            draft.value = "retryable-placeholder"
        }

        let task = try #require(model.saveSecret(secret))
        await task.value

        let calls = service.calls(to: .answerSecretRequest)
        #expect(calls.count == 2)
        #expect(Set(calls).count == 1, "the same hosts and the same value length both times")
        #expect(model.secretDraft(for: secret).value.isEmpty)
        #expect(model.pendingItems(questions: [], secretRequests: [secret]).isEmpty)
    }

    @Test func aRefusedHostKeepsTheDraftAndShowsTheMessage() async throws {
        let secret = Sample.secretRequest()
        let (_, service, model) = makeRig(secretRequests: [secret])
        service.onNext(.answerSecretRequest, .fail(.refusal(.invalidHost)))
        model.updateSecretDraft(for: secret) { $0.value = "kept-for-another-try" }

        let first = try #require(model.saveSecret(secret))
        await first.value

        #expect(model.submission(for: secret.id).errorMessage != nil)
        #expect(model.secretDraft(for: secret).value == "kept-for-another-try")
        #expect(!model.pendingItems(questions: [], secretRequests: [secret]).isEmpty)

        // Editing the hosts clears the message; the next tap sends again.
        model.updateSecretDraft(for: secret) { $0.removeHost("api.stripe.com") }
        #expect(model.submission(for: secret.id) == .idle)
    }

    @Test func leavingTheChatDropsASecretThatIsStillOnItsWay() async throws {
        let secret = Sample.secretRequest()
        let gate = SampleGate()
        let (_, service, model) = makeRig(secretRequests: [secret], sleep: { _ in try await gate.pass() })
        service.onNext(.answerSecretRequest, .fail(.noAnswer))
        model.updateSecretDraft(for: secret) { $0.value = "typed-value" }

        let task = try #require(model.saveSecret(secret))
        await gate.arrived()
        model.leave()
        #expect(model.secretDraft(for: secret).value.isEmpty)

        gate.release()
        await task.value

        #expect(service.calls(to: .answerSecretRequest).count == 1, "no second try after the person left")
        #expect(model.submission(for: secret.id) == .idle)
        #expect(!model.isWaitingForConnection(secret.id))
    }

    @Test func aSecretDeclineKeepsSendingAfterTheChatIsLeft() async throws {
        let secret = Sample.secretRequest()
        let gate = SampleGate()
        let (_, service, model) = makeRig(secretRequests: [secret], sleep: { _ in try await gate.pass() })
        service.onNext(.answerSecretRequest, .fail(.noAnswer))

        let task = try #require(model.declineSecret(secret))
        await gate.arrived()
        model.leave()
        gate.release()
        await task.value

        #expect(service.calls(to: .answerSecretRequest).count == 2, "the decline went again after the person left")
        #expect(model.pendingItems(questions: [], secretRequests: [secret]).isEmpty)
    }

    @Test func aQuestionKeepsSendingAfterTheChatIsLeft() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let gate = SampleGate()
        let (_, service, model) = makeRig(questions: [question], sleep: { _ in try await gate.pass() })
        service.onNext(.answerQuestion, .fail(.noAnswer))
        model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }

        let task = try #require(model.submitQuestion(question))
        await gate.arrived()
        model.leave()
        gate.release()
        await task.value

        #expect(service.calls(to: .answerQuestion).count == 2)
        #expect(model.pendingItems(questions: [question], secretRequests: []).isEmpty)
    }

    @Test func theFocusedRequestComesFirst() {
        let older = Sample.question(id: QuestionID(Sample.uuid(311)), createdAt: Sample.ago(minutes: 10))
        let newer = Sample.secretRequest(id: SecretRequestID(Sample.uuid(312)), createdAt: Sample.ago(minutes: 2))
        let (_, _, model) = makeRig(questions: [older], secretRequests: [newer])

        #expect(
            model.pendingItems(questions: [older], secretRequests: [newer]) == [.question(older), .secret(newer)])
        #expect(
            model.pendingItems(questions: [older], secretRequests: [newer], focus: newer.id.rawValue)
                == [.secret(newer), .question(older)])
        // One that is no longer pending changes nothing.
        #expect(
            model.pendingItems(questions: [older], secretRequests: [newer], focus: "gone")
                == [.question(older), .secret(newer)])
    }

    @Test func resolvingTellsTheAppWhichRequestWasTaken() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let session = Sample.session(questions: [question])
        let service = SampleService(.inbox)
        service.update { $0.store(session) }
        let taken = TakenRequests()
        let model = RequestsModel(sessionID: session.id, service: service, onResolved: { taken.ids.append($0) })
        model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }

        let task = try #require(model.submitQuestion(question))
        await task.value

        #expect(taken.ids == [question.id.rawValue])
    }

    @Test func pendingItemsFilterDecidedAndOrderOldestFirst() {
        let olderQuestion = Sample.question(id: QuestionID(Sample.uuid(301)), createdAt: Sample.ago(minutes: 10))
        let newerSecret = Sample.secretRequest(id: SecretRequestID(Sample.uuid(302)), createdAt: Sample.ago(minutes: 2))
        let answeredQuestion = Sample.question(
            id: QuestionID(Sample.uuid(303)),
            state: .declined(decidedAt: Sample.now),
            createdAt: Sample.ago(minutes: 20)
        )
        let providedSecret = Sample.secretRequest(
            id: SecretRequestID(Sample.uuid(304)),
            state: .provided(confirmedHosts: ["api.stripe.com"], decidedAt: Sample.now),
            createdAt: Sample.ago(minutes: 15)
        )

        let (_, _, model) = makeRig(
            questions: [olderQuestion, answeredQuestion],
            secretRequests: [newerSecret, providedSecret]
        )

        let items = model.pendingItems(
            questions: [olderQuestion, answeredQuestion],
            secretRequests: [newerSecret, providedSecret]
        )
        #expect(items == [.question(olderQuestion), .secret(newerSecret)])
    }

    @Test func syncDropsStaleDraftsAndWipesSecrets() {
        let secret = Sample.secretRequest()
        let (session, _, model) = makeRig(secretRequests: [secret])

        model.updateSecretDraft(for: secret) { $0.value = "temp-secret" }
        #expect(model.secretDraft(for: secret).value == "temp-secret")

        // Server removes the pending secret (e.g. answered on another device).
        model.sync(sessionID: session.id, questions: [], secretRequests: [])
        #expect(model.secretDraft(for: secret).value.isEmpty)
    }

    @Test func syncSwitchingSessionCancelsInFlightSendsAndWipesSecrets() async throws {
        let secret = Sample.secretRequest()
        let gate = SampleGate()
        let (_, service, model) = makeRig(secretRequests: [secret], sleep: { _ in try await gate.pass() })
        service.onNext(.answerSecretRequest, .fail(.noAnswer))
        model.updateSecretDraft(for: secret) { $0.value = "session-a-secret" }

        let task = try #require(model.saveSecret(secret))
        await gate.arrived()

        // Switching to another session must cancel the pending retry and wipe held state.
        let other = SessionID(Sample.uuid(999))
        model.sync(sessionID: other, questions: [], secretRequests: [])
        #expect(model.secretDraft(for: secret).value.isEmpty)
        #expect(model.submission(for: secret.id) == .idle)
        #expect(!model.isWaitingForConnection(secret.id))

        gate.release()
        await task.value
        #expect(service.calls(to: .answerSecretRequest).count == 1, "cancelled task must not retry after session switch")
    }

    @Test func syncCancelsInFlightRetryWhenRequestLeavesSameSession() async throws {
        let secret = Sample.secretRequest()
        let gate = SampleGate()
        let (session, service, model) = makeRig(secretRequests: [secret], sleep: { _ in try await gate.pass() })
        service.onNext(.answerSecretRequest, .fail(.noAnswer))
        model.updateSecretDraft(for: secret) { $0.value = "resolved-elsewhere" }

        let task = try #require(model.saveSecret(secret))
        await gate.arrived()

        // The request was answered on another device, so the session snapshot no longer lists it as pending.
        model.sync(sessionID: session.id, questions: [], secretRequests: [])
        #expect(model.submission(for: secret.id) == .idle)
        #expect(!model.isWaitingForConnection(secret.id))

        gate.release()
        await task.value
        #expect(service.calls(to: .answerSecretRequest).count == 1, "sync must cancel retry for resolved request")
    }

    @Test func modelDeallocatesWhenActiveTaskIsInFlight() {
        let question = Sample.question(items: [Sample.questionItem()])
        let session = Sample.session(questions: [question])
        let service = SampleService(.inbox)
        service.update { $0.store(session) }
        let gate = service.holdNext(.answerQuestion)

        var model: RequestsModel? = RequestsModel(sessionID: session.id, service: service)
        model?.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }
        _ = model?.submitQuestion(question)

        weak let weakModel = model
        model = nil
        gate.release()

        #expect(weakModel == nil)
    }
}

@Suite("CardRoom")
struct CardRoomTests {
    @Test func scrollCapMeasuresAvailableRoomAndRespectsMinimumFloor() {
        #expect(CardRoom().scrollCap == nil)

        // The card is 500 tall with a 300 scrolling middle, so 200 is fixed chrome. With 420 points above
        // the keyboard, the scrolling middle gets 220; when squeezed to 150, it stops at minimumScroll.
        #expect(CardRoom(frame: .init(height: 500, above: 420), scrollHeight: 300).scrollCap == 220)
        #expect(CardRoom(frame: .init(height: 500, above: 150), scrollHeight: 300).scrollCap == CardRoom.minimumScroll)
    }
}

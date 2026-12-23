import Foundation
import SwiftUI
import Testing
import UIKit

@testable import CloudSWE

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

    @Test func anAnswerAndANoteHaveALimit() {
        let item = Sample.questionItem()
        var draft = QuestionItemDraft(customText: String(repeating: "a", count: 8_000))
        #expect(draft.isValid(for: item))
        draft.customText += "a"
        #expect(draft.answerProblem == "Answer must be 8000 characters or fewer.")

        draft = QuestionItemDraft(selectedOptionIndexes: [0], notes: String(repeating: "a", count: 2_000))
        #expect(draft.isValid(for: item))
        draft.notes += "a"
        #expect(draft.noteProblem == "Note must be 2000 characters or fewer.")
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

        #expect(model.pendingItems(in: session).isEmpty)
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

        #expect(model.pendingItems(in: session).isEmpty)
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
        let (session, service, model) = makeRig(questions: [question])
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
        #expect(model.pendingItems(in: session).isEmpty)
    }

    @Test func aRefusalStopsTheSendAndShowsTheServersMessage() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        let (session, service, model) = makeRig(questions: [question])
        service.onNext(.answerQuestion, .fail(.refusal(.invalidRequest)))
        model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }

        let first = try #require(model.submitQuestion(question))
        await first.value

        #expect(model.submission(for: question.id).errorMessage != nil)
        #expect(service.calls(to: .answerQuestion).count == 1)
        #expect(!model.pendingItems(in: session).isEmpty)

        // The draft is still there: one more tap sends it.
        let retry = try #require(model.submitQuestion(question))
        await retry.value
        #expect(model.submission(for: question.id) == .idle)
        #expect(model.pendingItems(in: session).isEmpty)
    }

    @Test func aRepeatAnswerThatTheServerAlreadyHasCountsAsDone() async throws {
        // Another phone answered first: the server returns that answer with 200, and the card goes away.
        let answered = Sample.question(
            items: [Sample.questionItem()],
            state: .declined)
        let pending = Sample.question(id: answered.id, items: [Sample.questionItem()])
        let (_, _, model) = makeRig(questions: [answered])

        model.updateQuestionDraft(for: pending) { $0.toggleOption(0, for: pending.questions[0], at: 0) }
        let task = try #require(model.submitQuestion(pending))
        await task.value

        #expect(model.submission(for: pending.id) == .idle)
        #expect(model.pendingItems(in: Sample.session(questions: [pending])).isEmpty)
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
        #expect(model.submission(for: question.id) == .sending(.answer))
        #expect(model.submitQuestion(question) == nil, "a second tap is not a second send")

        gate.release()
        await task.value
        #expect(!model.isWaitingForConnection(question.id))
    }

    @Test func secretRequestSavesAndWipesValue() async throws {
        let secret = Sample.secretRequest(hosts: ["files.stripe.com"])
        let (session, service, model) = makeRig(secretRequests: [secret])
        #expect(model.saveSecret(secret) == nil, "nothing is sent without a key")
        model.setSecretValue("test-placeholder-value", for: secret)

        let task = try #require(model.saveSecret(secret))
        await task.value

        // Value is wiped and never retained after saving.
        #expect(model.secretValue(for: secret).isEmpty)
        #expect(model.pendingItems(in: session).isEmpty)

        let updated = try await service.session(session.id)
        let stored = try #require(updated.secretRequests.first(where: { $0.id == secret.id }))
        #expect(stored.state.known == .provided)
        #expect(try secretHosts(service, "STRIPE_API_KEY") == ["api.stripe.com", "files.stripe.com"])
    }

    @Test func aSavedKeyIsAllowedWithoutEnteringIt() async throws {
        let secret = Sample.secretRequest(name: "OPENAI_API_KEY", hosts: ["api.openai.com"], saved: true)
        let (session, service, model) = makeRig(secretRequests: [secret])
        #expect(try secretHosts(service, "OPENAI_API_KEY") == [])

        let task = try #require(model.saveSecret(secret))
        await task.value

        #expect(model.pendingItems(in: session).isEmpty)
        #expect(try secretHosts(service, "OPENAI_API_KEY") == ["api.openai.com"])
    }

    private func secretHosts(_ service: SampleService, _ name: String) throws -> [String]? {
        try #require(service.state.environments.first { $0.name == "staging" }).networkSecrets[name]?.hosts
    }

    @Test func decliningSecretWipesTypedValueImmediately() async throws {
        let secret = Sample.secretRequest()
        let (session, service, model) = makeRig(secretRequests: [secret])
        let gate = service.holdNext(.answerSecretRequest)

        model.setSecretValue("typed-before-decline", for: secret)

        let task = try #require(model.declineSecret(secret))
        // Wiped even before the network round trip completes.
        #expect(model.secretValue(for: secret).isEmpty)

        gate.release()
        await task.value

        let updated = try await service.session(session.id)
        let stored = try #require(updated.secretRequests.first(where: { $0.id == secret.id }))
        #expect(stored.state.known == .declined)
    }

    @Test func secretNoAnswerSendsTheSameValueAgainThenWipesIt() async throws {
        let secret = Sample.secretRequest()
        let (session, service, model) = makeRig(secretRequests: [secret])
        service.onNext(.answerSecretRequest, .fail(.noAnswer))

        model.setSecretValue("retryable-placeholder", for: secret)

        let task = try #require(model.saveSecret(secret))
        await task.value

        let calls = service.calls(to: .answerSecretRequest)
        #expect(calls.count == 2)
        #expect(Set(calls).count == 1, "the same value length both times")
        #expect(model.secretValue(for: secret).isEmpty)
        #expect(model.pendingItems(in: session).isEmpty)
    }

    @Test func aRefusedKeyKeepsTheDraftAndShowsTheMessage() async throws {
        let secret = Sample.secretRequest()
        let (session, service, model) = makeRig(secretRequests: [secret])
        service.onNext(.answerSecretRequest, .fail(.refusal(.networkSecretUnfit)))
        model.setSecretValue("kept-for-another-try", for: secret)

        let first = try #require(model.saveSecret(secret))
        await first.value

        #expect(model.submission(for: secret.id).errorMessage != nil)
        #expect(model.secretValue(for: secret) == "kept-for-another-try")
        #expect(!model.pendingItems(in: session).isEmpty)

        // Editing the key clears the message; the next tap sends again.
        model.setSecretValue("another-key", for: secret)
        #expect(model.submission(for: secret.id) == .idle)
    }

    @Test func leavingTheChatDropsASecretThatIsStillOnItsWay() async throws {
        let secret = Sample.secretRequest()
        let gate = SampleGate()
        let (_, service, model) = makeRig(secretRequests: [secret], sleep: { _ in try await gate.pass() })
        service.onNext(.answerSecretRequest, .fail(.noAnswer))
        model.setSecretValue("typed-value", for: secret)

        let task = try #require(model.saveSecret(secret))
        await gate.arrived()
        model.leave()
        #expect(model.secretValue(for: secret).isEmpty)

        gate.release()
        await task.value

        #expect(service.calls(to: .answerSecretRequest).count == 1, "no second try after the person left")
        #expect(model.submission(for: secret.id) == .idle)
        #expect(!model.isWaitingForConnection(secret.id))
    }

    /// Leaves the chat while a send waits for a connection, and checks it goes again and is done.
    private func expectKeepsSending(
        _ route: SampleRoute, questions: [Question] = [], secretRequests: [SecretRequest] = [],
        send: (RequestsModel) -> Task<Void, Never>?
    ) async throws {
        let gate = SampleGate()
        let (session, service, model) = makeRig(
            questions: questions, secretRequests: secretRequests, sleep: { _ in try await gate.pass() })
        service.onNext(route, .fail(.noAnswer))

        let task = try #require(send(model))
        await gate.arrived()
        model.leave()
        gate.release()
        await task.value

        #expect(service.calls(to: route).count == 2, "it went again after the person left")
        #expect(model.pendingItems(in: session).isEmpty)
    }

    @Test func aSecretDeclineKeepsSendingAfterTheChatIsLeft() async throws {
        let secret = Sample.secretRequest()
        try await expectKeepsSending(.answerSecretRequest, secretRequests: [secret]) { $0.declineSecret(secret) }
    }

    /// An allow holds no key.
    @Test func anAllowKeepsSendingAfterTheChatIsLeft() async throws {
        let secret = Sample.secretRequest(name: "OPENAI_API_KEY", hosts: ["api.openai.com"], saved: true)
        try await expectKeepsSending(.answerSecretRequest, secretRequests: [secret]) { $0.saveSecret(secret) }
    }

    @Test func aQuestionKeepsSendingAfterTheChatIsLeft() async throws {
        let question = Sample.question(items: [Sample.questionItem()])
        try await expectKeepsSending(.answerQuestion, questions: [question]) { model in
            model.updateQuestionDraft(for: question) { $0.toggleOption(0, for: question.questions[0], at: 0) }
            return model.submitQuestion(question)
        }
    }

    @Test func theFocusedRequestComesFirst() {
        let older = Sample.question(id: QuestionID(Sample.uuid(311)), createdAt: Sample.ago(minutes: 10))
        let newer = Sample.secretRequest(id: SecretRequestID(Sample.uuid(312)), createdAt: Sample.ago(minutes: 2))
        let (session, _, model) = makeRig(questions: [older], secretRequests: [newer])

        #expect(model.pendingItems(in: session) == [.question(older), .secret(newer)])
        #expect(model.pendingItems(in: session, focus: newer.id.rawValue) == [.secret(newer), .question(older)])
        // One that is no longer pending changes nothing.
        #expect(model.pendingItems(in: session, focus: "gone") == [.question(older), .secret(newer)])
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
            state: .declined,
            createdAt: Sample.ago(minutes: 20)
        )
        let providedSecret = Sample.secretRequest(
            id: SecretRequestID(Sample.uuid(304)),
            state: .provided,
            createdAt: Sample.ago(minutes: 15)
        )

        let (session, _, model) = makeRig(
            questions: [olderQuestion, answeredQuestion],
            secretRequests: [newerSecret, providedSecret]
        )

        #expect(model.pendingItems(in: session) == [.question(olderQuestion), .secret(newerSecret)])
    }

    @Test func syncDropsStaleDraftsAndWipesSecrets() {
        let secret = Sample.secretRequest()
        let (session, _, model) = makeRig(secretRequests: [secret])

        model.setSecretValue("temp-secret", for: secret)
        #expect(model.secretValue(for: secret) == "temp-secret")

        // Server removes the pending secret (e.g. answered on another device).
        model.sync(with: session.changing { $0.secretRequests = [] })
        #expect(model.secretValue(for: secret).isEmpty)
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

@Suite("Request cards", .timeLimit(.minutes(1)))
struct RequestCardTests {
    private let service = SampleService(.inbox)

    private func card(_ question: Question) -> (OnScreen, RequestsModel) {
        let model = RequestsModel(sessionID: "chat", service: service)
        return (OnScreen(QuestionRequestCard(question: question, model: model)), model)
    }

    @Test func anOptionsPreviewShowsOnRequestAndWhenItIsPicked() async throws {
        let options = [("Timers", "Built in."), ("Clock", "A seam.")].map {
            QuestionItem.Option(label: $0.0, description: $0.1, preview: $0.0 == "Clock" ? "let clock = Clock()" : nil)
        }
        let (screen, _) = card(Sample.question(items: [
            QuestionItem(question: "Which?", header: "Clock", options: options, multiSelect: false)
        ]))
        func shows() -> Bool { screen.labels.contains { $0.contains("let clock = Clock()") } }
        try await screen.find("Show preview")
        #expect(!shows())
        try await screen.press("Show preview")
        try await screen.find("Hide preview")
        #expect(shows())
        try await screen.press("Hide preview")
        try await screen.wait("the code gone") { !shows() }
        try await screen.press("Clock, A seam.")
        try await screen.wait("the picked option's code", for: shows)
    }

    @Test func theLastPageGoesBackToAnUnansweredQuestion() async throws {
        let items = ["First?", "Second?", "Third?"].map { Sample.questionItem($0) }
        let question = Sample.question(items: items)
        let (screen, model) = card(question)
        model.updateQuestionDraft(for: question) { draft in
            draft.toggleOption(0, for: items[1], at: 1)
            draft.toggleOption(0, for: items[2], at: 2)
            draft.pageIndex = 2
        }
        try await screen.find("Third?")
        try await screen.press("Next")
        try await screen.find("First?")
    }

    @Test func aBadlyFormedKeySaysWhyAndCannotBeSaved() async throws {
        let request = Sample.secretRequest()
        let model = RequestsModel(sessionID: "chat", service: service)
        let screen = OnScreen(SecretRequestCard(request: request, model: model))
        func canSave() async throws -> Bool {
            try await !screen.find("Save key").accessibilityTraits.contains(.notEnabled)
        }
        #expect(try await !canSave())
        model.setSecretValue("sk-first\nsk-second", for: request)
        try await screen.find("A secret's value can't contain line breaks or null characters.")
        #expect(try await !canSave())
        model.setSecretValue("sk-first", for: request)
        try await screen.wait("a key that fits") { screen.element("Save key")?.accessibilityTraits.contains(.notEnabled) == false }
    }
}

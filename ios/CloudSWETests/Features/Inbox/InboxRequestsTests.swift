import Foundation
import Testing

@testable import CloudSWE

@Suite("InboxRequests", .timeLimit(.minutes(1)))
struct InboxRequestsTests {
    private func question(_ n: Int, age: Double = 5) -> Question {
        Sample.question(
            id: QuestionID(Sample.uuid(500 + n)), items: [Sample.questionItem("Question \(n)?")],
            createdAt: Sample.ago(minutes: age))
    }

    private func chat(
        _ title: String, minutesAgo: Double, questions: [Question] = [], secretRequests: [SecretRequest] = []
    ) -> Session {
        Sample.session(
            title: title, run: .idle, questions: questions, secretRequests: secretRequests,
            updatedAt: Sample.ago(minutes: minutesAgo))
    }

    private func make(
        _ sessions: [Session], pageSize: Int? = nil
    ) -> (service: SampleService, list: SessionListStore, inbox: InboxRequests) {
        var state = SampleState()
        state.pageSize = pageSize
        for session in sessions { state.add(session) }
        let service = SampleService(state)
        let list = SessionListStore(service: service, now: { Sample.now })
        return (service, list, InboxRequests(service: service, sessions: list, sleep: { _ in }))
    }

    @Test func listsEveryOpenRequestNewestFirst() async {
        let older = question(1, age: 30)
        let newer = question(2, age: 3)
        let secret = Sample.secretRequest(createdAt: Sample.ago(minutes: 10))
        let (_, _, inbox) = make([
            chat("Quiet chat", minutesAgo: 1),
            chat("Asks", minutesAgo: 2, questions: [older, newer]),
            chat("Needs a key", minutesAgo: 3, secretRequests: [secret]),
        ])

        await inbox.refresh()

        #expect(inbox.items.map(\.id) == [newer.id.rawValue, secret.id.rawValue, older.id.rawValue])
        #expect(inbox.count == 3)
    }

    @Test func anOpenRequestInAnOlderPageOfChatsIsFound() async {
        let old = question(1)
        var sessions = (1...5).map { chat("Chat \($0)", minutesAgo: Double($0)) }
        sessions.append(chat("The oldest chat", minutesAgo: 600, questions: [old]))
        let (service, _, inbox) = make(sessions, pageSize: 2)

        await inbox.refresh()

        #expect(inbox.items.map(\.id) == [old.id.rawValue])
        #expect(service.calls(to: .sessions).count == 3, "three pages of two chats")
        // Only the chat that has something open is read.
        #expect(service.calls(to: .session).count == 1)
    }

    @Test func answeredAndDecidedRequestsAreNotCards() async {
        let open = question(1)
        let answered = Sample.question(
            id: QuestionID(Sample.uuid(520)), state: .declined(decidedAt: Sample.now))
        let (_, _, inbox) = make([chat("Mixed", minutesAgo: 1, questions: [open, answered])])

        await inbox.refresh()

        #expect(inbox.items.map(\.id) == [open.id.rawValue])
    }

    @Test func noOpenRequestsIsAnEmptyLoadedList() async {
        let (_, _, inbox) = make([chat("Quiet", minutesAgo: 1)])

        await inbox.refresh()

        #expect(inbox.state == .loaded([]))
        #expect(inbox.count == 0)
    }

    @Test func aFailedFirstRefreshFailsAndTheNextOneRecovers() async {
        let (service, _, inbox) = make([chat("Asks", minutesAgo: 1, questions: [question(1)])])
        service.onNext(.sessions, .fail(.noAnswer))

        await inbox.refresh()
        #expect(inbox.state == .failed(.noAnswer))

        await inbox.refresh()
        #expect(inbox.items.count == 1)
    }

    @Test func aFailedRefreshKeepsTheCardsAlreadyShown() async {
        let (service, _, inbox) = make([chat("Asks", minutesAgo: 1, questions: [question(1)])])
        await inbox.refresh()
        service.onNext(.sessions, .fail(.noAnswer))

        await inbox.refresh()

        #expect(inbox.items.count == 1)
        #expect(inbox.failure == .noAnswer)
    }

    @Test func aChatDeletedMeanwhileDoesNotFailTheRefresh() async {
        // The row is listed, then its session is gone by the time it is read.
        let (service, _, inbox) = make([chat("Gone", minutesAgo: 1, questions: [question(1)])])
        service.onNext(.session, .fail(.refusal(.sessionNotFound)))

        await inbox.refresh()

        #expect(inbox.state == .loaded([]))
    }

    @Test func anotherFailureWhileReadingAChatFailsTheRefresh() async {
        let (service, _, inbox) = make([chat("Asks", minutesAgo: 1, questions: [question(1)])])
        service.onEvery(.session, .fail(.noAnswer))

        await inbox.refresh()

        #expect(inbox.state == .failed(.noAnswer))
    }

    @Test func anOpenChatsNewQuestionCountsAtOnce() async {
        let (_, list, inbox) = make([chat("Working", minutesAgo: 1)])
        await list.chats.refresh()
        await inbox.refresh()
        #expect(inbox.count == 0)

        let fresh = question(1)
        inbox.note(session: list.chats.rows[0].id, questions: [fresh], secretRequests: [])

        #expect(inbox.items.map(\.id) == [fresh.id.rawValue])
        #expect(inbox.count == 1)
        #expect(list.chats.rows[0].openRequests == 1, "the chat list's row counts it too")
    }

    @Test func anOpenChatsAnsweredQuestionLeavesAtOnce() async {
        let asked = question(1)
        let (_, list, inbox) = make([chat("Asks", minutesAgo: 1, questions: [asked])])
        await list.chats.refresh()
        await inbox.refresh()
        #expect(inbox.count == 1)

        let decided = Question(id: asked.id, questions: asked.questions, createdAt: asked.createdAt, state: .declined(decidedAt: Sample.now))
        inbox.note(session: list.chats.rows[0].id, questions: [decided], secretRequests: [])

        #expect(inbox.count == 0)
        #expect(list.chats.rows[0].openRequests == 0)
    }

    @Test func aRefreshThatStartedBeforeANoteDoesNotUndoIt() async {
        let (service, list, inbox) = make([chat("Working", minutesAgo: 1)])
        await list.chats.refresh()
        await inbox.refresh()

        // The refresh's list answer is made now, from a chat with nothing open, and arrives late.
        let slow = SampleGate()
        service.onNext(.sessions, .holdAnswer(slow))
        let refreshing = Task { await inbox.refresh() }
        await slow.arrived()
        let fresh = question(1)
        inbox.note(session: list.chats.rows[0].id, questions: [fresh], secretRequests: [])
        slow.release()
        await refreshing.value

        #expect(inbox.items.map(\.id) == [fresh.id.rawValue], "the older answer must not take the card away")
    }

    @Test func theCardsAreReadAgainOnlyOnceTheyAreOld() async {
        var state = SampleState()
        state.add(chat("Asks", minutesAgo: 1, questions: [question(1)]))
        let service = SampleService(state)
        let clock = TestClock()
        let list = SessionListStore(service: service, now: { clock.date })
        let inbox = InboxRequests(service: service, sessions: list, sleep: { _ in })
        let gate = service.holdNext(.sessions)
        let first = Task { await inbox.refresh(ifOlderThan: InboxRequests.refreshAfter) }
        await gate.arrived()
        await inbox.refresh(ifOlderThan: InboxRequests.refreshAfter)
        gate.release()
        await first.value
        await inbox.refresh(ifOlderThan: InboxRequests.refreshAfter)
        #expect(service.calls(to: .sessions).count == 1, "one on its way, then one just read")
        #expect(inbox.count == 1)

        clock.date = Sample.now.addingTimeInterval(InboxRequests.refreshAfter)
        await inbox.refresh(ifOlderThan: InboxRequests.refreshAfter)
        #expect(service.calls(to: .sessions).count == 2)
    }

    @Test func settlingTakesTheCardAwayAndRefreshes() async {
        let asked = question(1)
        let other = question(2)
        let (_, list, inbox) = make([chat("Asks", minutesAgo: 1, questions: [asked, other])])
        await list.chats.refresh()
        await inbox.refresh()
        let session = inbox.items[0].session.id

        inbox.settle(asked.id.rawValue, in: session)

        #expect(inbox.items.map(\.id) == [other.id.rawValue])
        #expect(list.chats.rows[0].openRequests == 1)
    }

    @Test func archivingAChatTakesItsCardsAndTheBadgeAtOnce() async throws {
        let asked = question(1)
        let session = chat("Asks", minutesAgo: 1, questions: [asked])
        let (service, list, inbox) = make([session, chat("Quiet", minutesAgo: 2)])
        await list.chats.refresh()
        await inbox.refresh()
        #expect(inbox.count == 1)

        let gate = service.holdNext(.archiveSession)
        let archiving = Task { try await list.archive(session.id) }
        await gate.arrived()
        #expect(inbox.items.isEmpty, "gone before the server answers")
        #expect(inbox.count == 0)

        gate.release()
        try await archiving.value
        #expect(inbox.count == 0)
        await inbox.refresh()
        #expect(inbox.count == 0, "the main list no longer holds the chat")
    }

    @Test func aRefusedArchiveBringsTheCardsBack() async throws {
        let session = chat("Asks", minutesAgo: 1, questions: [question(1)])
        let (service, list, inbox) = make([session])
        await list.chats.refresh()
        await inbox.refresh()
        service.onNext(.archiveSession, .fail(.noAnswer))

        await #expect(throws: ServiceError.noAnswer) { try await list.archive(session.id) }

        try await eventually { inbox.count == 1 }
        #expect(inbox.items.first?.session.id == session.id)
    }

    @Test func unarchivingAChatBringsItsCardsBack() async throws {
        let asked = question(1)
        let session = chat("Asks", minutesAgo: 1, questions: [asked])
        let (_, list, inbox) = make([session])
        await list.chats.refresh()
        await inbox.refresh()
        try await list.archive(session.id)
        #expect(inbox.count == 0)

        try await list.unarchive(session.id)

        try await eventually { inbox.count == 1 }
        #expect(inbox.items.map(\.id) == [asked.id.rawValue])
        #expect(list.chats.rows.first { $0.id == session.id }?.openRequests == 1)
    }

    @Test func answeringFromTheChatsModelSettlesTheInbox() async throws {
        let asked = question(1)
        let session = chat("Asks", minutesAgo: 1, questions: [asked])
        let (service, list, inbox) = make([session])
        await list.chats.refresh()
        await inbox.refresh()
        #expect(inbox.count == 1)

        let model = inbox.model(for: session.id)
        model.updateQuestionDraft(for: asked) { $0.toggleOption(0, for: asked.questions[0], at: 0) }
        let task = try #require(model.submitQuestion(asked))
        await task.value

        #expect(inbox.count == 0)
        #expect(service.calls(to: .answerQuestion).count == 1)
        #expect(inbox.model(for: session.id) === model, "one model per chat")
    }

    @Test func declineFromTheInboxGoesThroughTheSameModel() async throws {
        let secret = Sample.secretRequest()
        let session = chat("Needs a key", minutesAgo: 1, secretRequests: [secret])
        let (service, list, inbox) = make([session])
        await list.chats.refresh()
        await inbox.refresh()

        let task = try #require(inbox.model(for: session.id).declineSecret(secret))
        await task.value

        #expect(inbox.count == 0)
        #expect(service.calls(to: .answerSecretRequest) == [.answerSecretRequest(secret.id, session.id, hosts: nil, valueLength: 0)])
    }
}

@Suite struct ChatDeepLinkTests {
    @Test func readsTheChatTheLinkNames() {
        #expect(ChatDeepLink.session(in: URL(string: "com.anmolhurkat.cloudswe:/chat/abc-123")!) == SessionID("abc-123"))
        #expect(ChatDeepLink.session(in: URL(string: "com.anmolhurkat.cloudswe://chat/abc-123")!) == SessionID("abc-123"))
    }

    @Test func otherLinksAreNotChats() {
        #expect(ChatDeepLink.session(in: URL(string: "com.anmolhurkat.cloudswe:/sign-in?code=x")!) == nil)
        #expect(ChatDeepLink.session(in: URL(string: "com.anmolhurkat.cloudswe:/chat")!) == nil)
        #expect(ChatDeepLink.session(in: URL(string: "com.anmolhurkat.cloudswe:/chat/a/b")!) == nil)
        #expect(ChatDeepLink.session(in: URL(string: "https://example.com/chat/abc")!) == nil)
    }
}

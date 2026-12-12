import Foundation
import Testing

@testable import CloudSWE

/// A steered message in the transcript: a bubble at the end while it waits, the same row once its entry arrives.
struct TranscriptSteerTests {
    typealias S = TranscriptSamples

    private let operation: OperationID = "op-steer"

    private func steer(_ state: TranscriptSteer.State, after: EntryID? = "9") -> TranscriptSteer {
        TranscriptSteer(operationId: operation, text: S.steer.text, images: [], after: after, state: state)
    }

    private func rows(
        _ session: Session = S.retrySession(), entries: [Entry] = S.retryEntries(), steers: [TranscriptSteer]
    ) -> [TranscriptRow] {
        TranscriptLayout.rows(entries: entries, live: .idle, session: session, steers: steers)
    }

    @Test func aWaitingSteerIsTheLastBubbleBeforeTheStatusLine() throws {
        let rows = rows(steers: [steer(.waiting)])
        let last = try #require(rows.last)
        #expect(last.content == .status(.working(since: S.retryStart)))
        let bubble = rows[rows.count - 2]
        #expect(bubble.id == "steer-op-steer")
        #expect(bubble.content == .user(text: S.steer.text, images: []))
        #expect(bubble.steer == .waiting)
        #expect(bubble.entry == nil)
        #expect(bubble.steerOperation == operation)
    }

    @Test func onceReadItIsOneRowUnderTheSameID() throws {
        let waiting = rows(steers: [steer(.waiting)])
        // The session stopped listing it and its entry arrived.
        let read = rows(entries: S.retryEntries() + [S.steerEntry], steers: [steer(.unlisted)])
        let bubbles = read.filter { $0.content == .user(text: S.steer.text, images: []) }
        try #require(bubbles.count == 1)
        #expect(bubbles[0].id == waiting[waiting.count - 2].id)
        #expect(bubbles[0].steer == .read)
        #expect(bubbles[0].entry == "10")
        #expect(!read.contains { $0.id == "u-10" })
    }

    @Test func theEntryWinsOverAWaitingStateStillListed() {
        // The entries event can come before the session event that stops listing it.
        let rows = rows(entries: S.retryEntries() + [S.steerEntry], steers: [steer(.waiting)])
        #expect(rows.count { $0.id == "steer-op-steer" } == 1)
        #expect(rows.first { $0.id == "steer-op-steer" }?.steer == .read)
    }

    @Test func aReadSteerKeepsItsBadgeAfterTheRunEnds() {
        let done = S.retrySession(run: .completed("run-retry"))
        let rows = rows(done, entries: S.retryEntries() + [S.steerEntry], steers: [steer(.unlisted)])
        #expect(rows.first { $0.id == "steer-op-steer" }?.steer == .read)
    }

    @Test func aMessageThatStartsATurnHasNoBadge() {
        let rows = rows(steers: [steer(.waiting)])
        let first = rows.first { if case .user = $0.content { true } else { false } }
        #expect(first?.id == "u-1")
        #expect(first?.steer == nil)
    }

    @Test func anUnlistedSteerShowsWhileTheAgentWorksAndGoesWhenItStopped() {
        #expect(rows(steers: [steer(.unlisted)]).contains { $0.id == "steer-op-steer" && $0.steer == .waiting })
        let stopped = S.retrySession(run: .cancelled("run-retry"))
        #expect(!rows(stopped, steers: [steer(.unlisted)]).contains { $0.id == "steer-op-steer" })
    }

    @Test func aSteerSentStillShowsWhileTheChatIsIdle() {
        let idle = S.retrySession(run: .completed("run-retry"))
        #expect(rows(idle, steers: [steer(.sending)]).last?.steer == .sending)
    }

    @Test func anEarlierMessageWithTheSameTextIsNotTheSteer() {
        let earlier = Sample.user(S.steer.text, id: "1", at: S.retryStart)
        let entries = [earlier] + S.retryEntries().dropFirst()
        let rows = rows(entries: entries, steers: [steer(.waiting)])
        #expect(rows.first?.id == "u-1")
        #expect(rows.first { $0.id == "steer-op-steer" }?.steer == .waiting)
    }

    @Test func twoSteersWithTheSameTextClaimTwoEntries() {
        let second = TranscriptSteer(operationId: "op-2", text: S.steer.text, images: [], after: "9", state: .waiting)
        let entries = S.retryEntries() + [S.steerEntry, Sample.user(S.steer.text, id: "11", at: Sample.now)]
        let matched = TranscriptSteer.entries(of: [steer(.waiting), second], in: entries)
        #expect(matched == ["10": operation, "11": "op-2"])
    }

    @Test func steersReadTogetherShareOneBadge() {
        let second = TranscriptSteer(
            operationId: "op-second", text: "And log each retry.", images: [], after: "9", state: .waiting)
        let waiting = rows(steers: [steer(.waiting), second]).filter { $0.steer != nil }
        #expect(waiting.map(\.joinsNextSteer) == [true, false])
        #expect(ChatScreen<Never, Never, Never>.gap(before: waiting[1], after: waiting[0]) == DSSpacing.xs)

        // One read and one still waiting say different things: each keeps its badge.
        let mixed = rows(entries: S.retryEntries() + [S.steerEntry], steers: [steer(.unlisted), second])
            .filter { $0.steer != nil }
        #expect(mixed.map(\.steer) == [.read, .waiting])
        #expect(mixed.map(\.joinsNextSteer) == [false, false])

        // A step between two steers keeps them apart.
        let apart = rows(steers: [steer(.waiting)]).filter { $0.steer != nil }
        #expect(apart.map(\.joinsNextSteer) == [false])
    }

    @Test func aSteerIsNeverPinned() {
        var pin = TranscriptPin()
        let before = rows(steers: [])
        pin.expect(after: before, at: Sample.now)
        let waiting = pin.settle(rows: rows(steers: [steer(.waiting)]), at: Sample.now)
        #expect(!waiting)
        let read = pin.settle(
            rows: rows(entries: S.retryEntries() + [S.steerEntry], steers: [steer(.unlisted)]), at: Sample.now)
        #expect(!read)
    }

    @Test func theBadgeSaysWhereTheSteerIs() {
        #expect(TranscriptRow.Steer.uploading(done: 1, of: 3).label == "Steer · uploading images · 1 of 3")
        #expect(TranscriptRow.Steer.uploading(done: 0, of: 1).label == "Steer · uploading image · 0 of 1")
        #expect(TranscriptRow.Steer.sending.label == "Steer · sending…")
        #expect(TranscriptRow.Steer.noAnswer.label == "Steer · no answer yet, trying again")
        #expect(TranscriptRow.Steer.waiting.label == "Steer · waiting to be read")
        #expect(TranscriptRow.Steer.read.label == "Steer")
        #expect(TranscriptRow.Steer.waiting.spoken == "steer, waiting to be read")
        #expect(TranscriptRow.Steer.read.spoken == "steer")
        #expect(TranscriptRow.Steer.waiting.canTakeBack)
        #expect(!TranscriptRow.Steer.sending.canTakeBack)
        #expect(!TranscriptRow.Steer.read.canTakeBack)
    }

    @Test func eachStateGivesItsBadge() {
        #expect(steer(.uploading(done: 1, of: 2)).badge(isActive: false) == .uploading(done: 1, of: 2))
        #expect(steer(.sending).badge(isActive: false) == .sending)
        #expect(steer(.noAnswer).badge(isActive: false) == .noAnswer)
        #expect(steer(.waiting).badge(isActive: false) == .waiting)
        #expect(steer(.read).badge(isActive: false) == .read)
        #expect(steer(.unlisted).badge(isActive: true) == .waiting)
        #expect(steer(.unlisted).badge(isActive: false) == nil)
    }
}

/// What the chat learns about steers it didn't send.
struct SteerLogTests {
    private let conversation = ConversationRef(session: "s", conversation: "1")

    @Test func notesWaitingSteersOnlyOnce() {
        var log = SteerLog()
        let steer = Sample.pendingInput("Cap it.", run: "run-a")
        log.note([steer], in: conversation, newest: "4")
        log.note([steer], in: conversation, newest: "6")
        #expect(log.steers.map(\.operationId) == [steer.operationId])
        #expect(log.steers.first?.after == "4")
        #expect(log.steers.first?.accepted == true)
    }

    @Test func leavesQueuedReadAndServerWrittenMessagesOut() {
        var log = SteerLog()
        log.note(
            [
                Sample.pendingInput("Then run the tests.", mode: .followUp, run: "run-q"),
                Sample.pendingInput("Already read.", status: .running, run: "run-r"),
                Sample.pendingInput(QuestionAnswers.declinedText, run: "run-a"),
            ], in: conversation, newest: nil)
        #expect(log.steers.isEmpty)
    }
}

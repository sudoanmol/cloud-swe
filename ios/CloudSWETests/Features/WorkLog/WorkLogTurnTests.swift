import Foundation
import Testing

@testable import CloudSWE

/// A chat of two turns twenty minutes apart: the work log of one turn says what that turn's transcript line says, and
/// the whole chat's time counts only the work.
struct WorkLogTurnTests {
    private let base = Sample.ago(minutes: 60)
    private let secondStart = Sample.ago(minutes: 40)

    /// Turn "1": two commands, 61 s from its message to its last step. Turn "5": two commands, 40 s.
    private var entries: [Entry] {
        [
            Sample.user("First.", id: "1", at: base),
            WorkLogSamples.tool("3", at: base.addingTimeInterval(10), "bash", ["command": .string("pnpm a")], outcome: .succeeded(output: "")),
            WorkLogSamples.tool("4", at: base.addingTimeInterval(61), "bash", ["command": .string("pnpm b")], outcome: .succeeded(output: "")),
            Sample.user("Second.", id: "5", at: secondStart),
            WorkLogSamples.tool("6", at: secondStart.addingTimeInterval(10), "bash", ["command": .string("pnpm c")], outcome: .succeeded(output: "")),
            WorkLogSamples.tool("7", at: secondStart.addingTimeInterval(40), "bash", ["command": .string("pnpm d")], outcome: .succeeded(output: "")),
        ]
    }

    private func chatLog(
        live: LiveState = .idle, run: RunState = .idle, now: Date? = nil, turn: EntryID?
    ) -> WorkLogLayout.Log {
        WorkLogLayout.log(
            entries: entries, live: live, session: Sample.session(run: run), now: now ?? Sample.now, turn: turn)
    }

    @Test func aTurnsLogListsOnlyItsStepsAndSaysWhatTheTranscriptLineSays() throws {
        let rows = TranscriptLayout.rows(entries: entries, live: .idle, session: Sample.session())
        let line = try #require(rows.first { $0.turn == "1" && $0.entry == "1" && isWorked($0) })
        #expect(line.content == .worked(seconds: 61, steps: 2))

        let log = chatLog(turn: "1")
        #expect(log.steps.flatMap(\.entries) == ["3", "4"])
        #expect(log.summary.seconds == 61)
        #expect(log.summary.steps == 2)
        #expect(log.summary.text == "Worked for 1m 01s · 2 steps")
        #expect(!log.summary.isWorking)

        let second = chatLog(turn: "5")
        #expect(second.steps.flatMap(\.entries) == ["6", "7"])
        #expect(second.summary.text == "Worked for 40s · 2 steps")
        #expect(rows.contains { $0.turn == "5" && $0.content == .worked(seconds: 40, steps: 2) })
    }

    @Test func theWholeChatsTimeIsTheSumOfItsTurnsNotWallTime() {
        let log = chatLog(turn: nil)
        #expect(log.steps.flatMap(\.entries) == ["3", "4", "6", "7"])
        #expect(log.summary.steps == 4)
        // 61 s + 40 s, not the 40 minutes between the chat's first and last entry.
        #expect(log.summary.seconds == 101)
        #expect(log.summary.text == "Worked for 1m 41s · 4 steps")
    }

    @Test func aTurnThatIsNotInTheChatShowsTheWholeChat() {
        #expect(chatLog(turn: "999") == chatLog(turn: nil))
        // An ID that is in the chat but starts no turn (a step's entry) is no turn either.
        #expect(chatLog(turn: "3") == chatLog(turn: nil))
    }

    @Test func aRunningChatCountsTheRunningTurnFromItsStart() {
        let live = Sample.live(tools: [Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_live")])
        let now = secondStart.addingTimeInterval(50)

        let whole = chatLog(live: live, run: .running("run-2"), now: now, turn: nil)
        #expect(whole.summary.isWorking)
        // The finished turn's 61 s plus the running turn's 50 s so far.
        #expect(whole.summary.seconds == 111)
        #expect(whole.steps.last?.isWorking == true)

        let running = chatLog(live: live, run: .running("run-2"), now: now, turn: "5")
        #expect(running.summary.isWorking)
        #expect(running.summary.seconds == 50)
        #expect(running.steps.last?.isWorking == true)

        // An older turn is finished work: no live step, and "Worked", not "Working".
        let older = chatLog(live: live, run: .running("run-2"), now: now, turn: "1")
        #expect(!older.summary.isWorking)
        #expect(older.summary.text == "Worked for 1m 01s · 2 steps")
        #expect(older.steps.allSatisfy { !$0.isWorking })
    }

    @Test func splitsTurnsTheWayTheTranscriptDoes() {
        let answer = Sample.user(QuestionAnswers.declinedText, id: "9", at: base.addingTimeInterval(80))
        let turns = TranscriptLayout.turns(entries + [answer])
        #expect(turns.map { $0.first?.id } == ["1", "5"])
        #expect(turns.last?.last?.id == "9")
    }

    private func isWorked(_ row: TranscriptRow) -> Bool {
        if case .worked = row.content { true } else { false }
    }
}

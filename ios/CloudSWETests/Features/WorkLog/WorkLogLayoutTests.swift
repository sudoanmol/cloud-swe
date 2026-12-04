import Foundation
import Testing

@testable import CloudSWE

/// 17's rows, built from the same samples the gallery draws.
struct WorkLogLayoutTests {
    private func log(
        _ entries: [Entry], live: LiveState = .idle, session: Session? = WorkLogSamples.boardSession,
        now: Date = Sample.now, liveStarts: [ToolCallID: Date] = [:]
    ) -> WorkLogLayout.Log {
        WorkLogLayout.log(entries: entries, live: live, session: session, now: now, liveStarts: liveStarts)
    }

    @Test func drawsTheBoardsWorkLog() throws {
        let log = log(WorkLogSamples.boardEntries)
        #expect(log.summary.text == "Worked for 6m 12s · 14 steps")
        #expect(log.summary.steps == 14)
        #expect(log.summary.groups == 7)
        #expect(
            log.steps.map(\.title) == [
                "Thought for 4s", "Read 3 files", "Ran 3 commands in parallel", "Edited 4 files", "pnpm typecheck",
                "pnpm test", "Opened pull request #8",
            ])

        let thought = try #require(log.steps.first)
        #expect(thought.detail == .prose(firstLine(of: WorkLogSamples.boardEntries[1])))
        #expect(thought.duration == 4)
        #expect(thought.entries == ["2"])
        #expect(thought.output == nil)

        #expect(log.steps[1].detail == .code("Scoreboard.tsx, styles.css, package.json"))
        #expect(log.steps[1].entries == ["4", "5", "6"])
        #expect(log.steps[2].detail == .code("rg \"color:\" · pnpm ls · git status"))
        #expect(log.steps[2].entries == ["8", "9", "10"])
        #expect(log.steps[3].detail == .diff("Scoreboard.tsx +3 more", added: 412, removed: 37))
        #expect(log.steps[3].entries == ["12", "13", "14", "15"])

        #expect(log.steps[4].title == "pnpm typecheck")
        #expect(log.steps[4].isCodeTitle)
        #expect(log.steps[4].output == "17")
        #expect(log.steps[4].outcome == .init(word: "Failed", tone: .failed, rest: "exit 2"))

        #expect(log.steps[5].title == "pnpm test")
        #expect(log.steps[5].duration == 12)
        #expect(log.steps[5].outcome == .init(word: "Passed", tone: .success, rest: "12s"))

        let pull = log.steps[6]
        #expect(pull.detail == .code("github.com/sudoanmol/bubbles/pull/8"))
        #expect(pull.link == URL(string: "https://github.com/sudoanmol/bubbles/pull/8"))
        #expect(pull.tone == .success)
    }

    @Test func readsEveryOutcome() throws {
        let base = Sample.ago(minutes: 10)
        let entries: [Entry] = [
            WorkLogSamples.tool(
                "1", at: base, "bash", ["command": .string("pnpm test")], outcome: .succeeded(output: nil),
                structuredOutput: WorkLogSamples.exitCode(0)),
            WorkLogSamples.tool(
                "2", at: base.addingTimeInterval(30), "bash", ["command": .string("pnpm typecheck")],
                outcome: .failed(.init(message: "Command exited with code 2", output: nil)),
                structuredOutput: WorkLogSamples.exitCode(2)),
            WorkLogSamples.tool(
                "3", at: base.addingTimeInterval(60), "bash", ["command": .string("pnpm dev")], outcome: .pending),
            WorkLogSamples.tool(
                "4", at: base.addingTimeInterval(90), "bash", ["command": .string("pnpm dev")],
                outcome: .running(output: "starting")),
            WorkLogSamples.tool(
                "5", at: base.addingTimeInterval(120), "bash", ["command": .string("pnpm dev")],
                outcome: .interrupted(.init(reason: "You stopped it.", output: nil))),
            WorkLogSamples.tool(
                "6", at: base.addingTimeInterval(150), "bash", ["command": .string("pnpm dev")],
                outcome: .uncertain(.init(operationId: "op-1", reason: "The sandbox restarted.", output: nil))),
            WorkLogSamples.tool(
                "7", at: base.addingTimeInterval(180), "bash", ["command": .string("pnpm dev")],
                outcome: .unavailable(reason: "The result is no longer kept.")),
        ]
        let steps = log(entries, session: nil, now: base.addingTimeInterval(180)).steps
        #expect(
            steps.map(\.outcome) == [
                .init(word: "Passed", tone: .success, rest: nil),
                .init(word: "Failed", tone: .failed, rest: "exit 2"),
                .init(word: "Waiting", tone: .working, rest: nil),
                .init(word: "Running", tone: .working, rest: "1m 30s"),
                .init(word: "Stopped", tone: .attention, rest: "You stopped it."),
                .init(word: "Outcome unknown", tone: .attention, rest: "The sandbox restarted."),
                .init(word: "Unavailable", tone: .attention, rest: "The result is no longer kept."),
            ])
        #expect(steps[1].tone == .failed)
        #expect(steps[4].tone == .attention)
    }

    @Test func groupsOnlyCallsStartedTogether() {
        let base = Sample.ago(minutes: 10)
        let entries: [Entry] = [
            WorkLogSamples.tool(
                "1", at: base, "bash", ["command": .string("git status")], outcome: .succeeded(output: "")),
            WorkLogSamples.tool(
                "2", at: base.addingTimeInterval(45), "bash", ["command": .string("pnpm test")],
                outcome: .succeeded(output: "")),
        ]
        let steps = log(entries, session: nil, now: base).steps
        #expect(steps.map(\.title) == ["git status", "pnpm test"])
    }

    @Test func groupsParallelCallsFromOneMessage() {
        let base = Sample.ago(minutes: 10)
        let call = WorkLogSamples.calls(
            "1", at: base,
            [
                (ToolCallID("toolu_2"), "bash", ["command": .string("rg -n theme src")]),
                (ToolCallID("toolu_3"), "bash", ["command": .string("pnpm ls")]),
            ])
        let entries = [
            call,
            WorkLogSamples.tool(
                "2", at: base.addingTimeInterval(2), "bash", ["command": .string("rg -n theme src")],
                outcome: .succeeded(output: "")),
            WorkLogSamples.tool(
                "3", at: base.addingTimeInterval(2.5), "bash", ["command": .string("pnpm ls")],
                outcome: .succeeded(output: "")),
        ]
        let steps = log(entries, session: nil, now: base).steps
        #expect(steps.count == 1)
        #expect(steps.first?.title == "Ran 2 commands in parallel")
        #expect(steps.first?.detail == .code("rg -n theme src · pnpm ls"))
        #expect(steps.first?.duration == 3)
    }

    @Test func readsACodeModeScriptsNestedCalls() throws {
        let nested = [
            NestedCallSummary(
                localId: 1, name: "read", argumentsPreview: "\"src/theme.ts\"", status: Open(.succeeded),
                durationMs: 42, error: nil),
            NestedCallSummary(
                localId: 2, name: "bash", argumentsPreview: "\"pnpm test\"", status: Open(.failed), durationMs: 900,
                error: "Command exited with code 1"),
        ]
        let entry = WorkLogSamples.tool(
            "1", at: Sample.ago(minutes: 1), "codemode", [:], outcome: .succeeded(output: nil), nested: nested)
        let step = try #require(log([entry], session: nil).steps.first)
        #expect(step.title == "Ran a script")
        #expect(step.detail == .code("read \"src/theme.ts\" +1 more"))
        #expect(step.nested == nested)
    }

    @Test func countsALiveRunAndTimesItFromNow() throws {
        let log = log(
            WorkLogSamples.runningSnapshotWithLive.history.entries, live: WorkLogSamples.runningLive,
            session: WorkLogSamples.runningSession, now: Sample.now, liveStarts: WorkLogSamples.runningStarts)
        #expect(log.summary.isWorking)
        #expect(log.summary.text == "Working for 1m 48s · 9 steps")
        let live = log.steps.suffix(2)
        #expect(live.map(\.title) == ["pnpm --filter server test proxy --watch", "Ran a script"])
        #expect(live.first?.outcome?.word == "Running")
        #expect(live.first?.isWorking == true)
        #expect(live.first?.duration == 12)
        #expect(live.last?.outcome?.rest == "3s")
        #expect(live.last?.nested.count == 2)
    }

    @Test func leavesOutTheToolsTheChatShowsElsewhere() {
        let entries = [
            WorkLogSamples.tool("1", at: Sample.ago(minutes: 1), "todo", [:], outcome: .succeeded(output: nil)),
            WorkLogSamples.tool("2", at: Sample.ago(minutes: 1), "ask_user_question", [:], outcome: .succeeded(output: nil)),
        ]
        #expect(log(entries, session: nil).steps.isEmpty)
    }

    @Test func mapsAToolsPathIntoTheBaseRepository() {
        let session = WorkLogSamples.boardSession
        #expect(WorkLogPaths.workspace("Scoreboard.tsx", in: session) == "bubbles/Scoreboard.tsx")
        #expect(WorkLogPaths.workspace("bubbles/Scoreboard.tsx", in: session) == "bubbles/Scoreboard.tsx")
        #expect(WorkLogPaths.workspace("./bubbles/styles.css", in: session) == "bubbles/styles.css")
        #expect(WorkLogPaths.workspace("../secret", in: session) == nil)
        #expect(WorkLogPaths.workspace("/home/user/x", in: session) == nil)
        #expect(WorkLogPaths.workspace("x", in: nil) == "x")
    }

    @Test func wiresEveryGalleryState() {
        #expect(
            GalleryCatalog.workLog.map(\.id) == [
                "work-log/default", "work-log/running", "command-output/default", "command-output/failed",
                "command-output/running", "command-output/images",
            ])
    }

    private func firstLine(of entry: Entry) -> String {
        guard case .message(let message) = entry.body else { return "" }
        let text =
            message.content.compactMap { block -> String? in
                if case .reasoning(let text) = block { text } else { nil }
            }.joined()
        return String(text.prefix { !$0.isNewline })
    }
}

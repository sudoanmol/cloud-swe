#if DEBUG
import Foundation

/// The sample chats for the transcript, with their exact text, times and counts.
nonisolated enum TranscriptSamples {
    // MARK: Retry Git proxy pushes

    static let retryRepo = Sample.repo(url: "https://github.com/sudoanmol/cloud-swe")
    /// Reads "Working for 1m 48s".
    static let retryStart = Sample.ago(minutes: 1.8)

    static func retrySession(
        run: RunState = .running("run-retry"), workspace: Workspace.State = .running,
        compaction: CompactionState? = nil, pending: [PendingInput] = []
    ) -> Session {
        Sample.session(
            id: "retry-proxy", title: "Retry Git proxy pushes", workspace: workspace, run: run, compaction: compaction,
            pending: pending, repos: [retryRepo], todos: Sample.todos, updatedAt: Sample.now)
    }

    /// A message steered into the retry run, waiting for the model.
    static let steer = PendingInput(
        operationId: "op-steer", runId: "run-steer", mode: Open(.steer), status: Open(.queued),
        text: "Cap the retries at three, and log each one.", attachments: [])

    /// A second steer sent right after the first, so the two wait together.
    static let secondSteer = PendingInput(
        operationId: "op-steer-2", runId: "run-steer-2", mode: Open(.steer), status: Open(.queued),
        text: "And say so in the PR description.", attachments: [])

    /// The steer, once the model read it: the entry after the retry run's last step, marked steered by the server.
    static let steerEntry = Sample.user(
        steer.text, id: "10", at: Sample.now.addingTimeInterval(-2),
        sent: .init(operationId: steer.operationId, steered: true))

    /// The retry run once it finished: the steer, the model's work on it, and its reply.
    static func steeredEntries() -> [Entry] {
        retryEntries(last: .succeeded(output: "")) + [
            steerEntry,
            Sample.tool(
                "edit", arguments: ["path": .string("proxy.ts")], outcome: .succeeded(output: nil), id: "11",
                details: .object(["patch": .string(patch(added: 4, removed: 1))]), at: Sample.now.addingTimeInterval(-1)),
            Sample.assistant(
                "Retries stop at three now, and each one is logged with its attempt number.", id: "12",
                at: Sample.now),
        ]
    }

    /// The steps, with the last command's outcome as given (running for 12 s, or unknown).
    static func retryEntries(last outcome: ToolOutcome = .running(output: nil)) -> [Entry] {
        let at = { (seconds: Double) in retryStart.addingTimeInterval(seconds) }
        let bash = { (id: EntryID, command: String) in
            Sample.tool(arguments: ["command": .string(command)], outcome: .succeeded(output: ""), id: id, at: at(20))
        }
        return [
            Sample.user(id: "1", at: retryStart),
            Sample.assistant(reasoning: retryThought, id: "2", at: at(4)),
            Sample.tool("read", arguments: ["path": .string("git/proxy.ts")], outcome: .succeeded(output: nil), id: "3",
                at: at(10)),
            bash("4", "rg -n \"push\" server/src/git"),
            bash("5", "git log --oneline -5 -- server/src/git/proxy.ts"),
            bash("6", "pnpm --filter server test proxy --list"),
            Sample.assistant(retryBetween, id: "7", at: at(60)),
            Sample.tool(
                "edit", arguments: ["path": .string("proxy.ts")], outcome: .succeeded(output: nil), id: "8",
                details: .object(["patch": .string(patch(added: 38, removed: 6))]), at: at(70)),
            Sample.tool(
                arguments: ["command": .string("pnpm --filter server test proxy")], outcome: outcome, id: "9",
                at: Sample.now.addingTimeInterval(-12)),
        ]
    }

    /// The retry turn, finished: its last command passed and the agent answered.
    static var retryDone: [Entry] {
        retryEntries(last: .succeeded(output: Sample.testOutput)) + [retryAnswer(at: Sample.now)]
    }

    private static func retryAnswer(at date: Date) -> Entry {
        Sample.assistant(
            "Pushes now retry on a 429 up to three times, backing off 1 s, 2 s and 4 s. `proxy.test.ts` covers it.",
            id: "12", at: date)
    }

    /// What the agent wrote between its reads and its edit.
    static let retryBetween = "The proxy forwards once. I'll wrap the upstream call in `retry()` and run its tests."

    /// The retry run's first thought: a heading, then paragraphs long enough to scroll inside its box.
    static let retryThought = """
        **Finding where pushes give up**

        The push path forwards once and gives up on any error. GitHub answers a burst of pushes with `429`, and \
        sometimes a `503` when it is busy, so a single attempt fails a push that would pass a second later.

        I'll read `git/proxy.ts` first to see how the upstream call is made, then check the tests that cover it:

        - whether a retry can resend the body (a stream can be read once)
        - how long a push may wait before the sandbox's `git` gives up
        - which statuses mean "try again" and which mean "stop": a `403` is a wrong token, never a busy server

        If the body is a stream I'll buffer it up to the 32 MiB cap and send anything larger once, as today. The \
        wait should double with jitter, so two sandboxes pushing at once don't retry in step.
        """

    /// The retry run while the model is still thinking: the thought so far, streaming.
    static let thinkingLive = LiveState(
        message: .init(
            createdAt: Sample.now.addingTimeInterval(-3),
            content: [.reasoning("The proxy test passed. Next I should check the fetch path, which has no retry yet")]),
        tools: [], toolsTruncated: false)

    // MARK: Dark mode for the scoreboard

    static let bubblesRepo = Sample.repo(url: "https://github.com/sudoanmol/bubbles")
    static let darkStart = Sample.ago(hours: 2)

    static func darkSession(
        run: RunState = .completed("run-dark"), compactionFailure: CompactionFailure? = nil
    ) -> Session {
        Sample.session(
            id: "dark-mode", title: "Dark mode for the scoreboard", workspace: .stopped, run: run,
            compactionFailure: compactionFailure, repos: [bubblesRepo], updatedAt: darkStart.addingTimeInterval(372))
    }

    static let darkReply = """
        Dark mode is in. The scoreboard follows the system setting and remembers a manual override. The switch lives \
        in [`src/theme.ts:42`](src/theme.ts:42) and the tests are in [`theme.test.ts`](theme.test.ts). I opened \
        [sudoanmol/bubbles#8](https://github.com/sudoanmol/bubbles/pull/8).
        """

    /// The first turn: the request, 14 steps over 6m 12s, and (unless the run failed) the reply.
    static func darkEntries(reply: Bool = true) -> [Entry] {
        let commands = [
            "rg -n \"theme\" src", "pnpm test", "pnpm test theme", "pnpm lint", "pnpm build", "pnpm test", "git status",
        ]
        let files = ["src/theme.ts", "src/scoreboard.tsx", "src/app.tsx", "src/theme.test.ts", "src/settings.tsx"]
        var entries: [Entry] = [
            Sample.user(
                "Add a dark mode to the scoreboard that follows the system setting, with a manual override.", id: "1",
                at: darkStart)
        ]
        for (index, file) in files.enumerated() {
            entries.append(
                Sample.tool("read", arguments: ["path": .string(file)], outcome: .succeeded(output: nil),
                    id: EntryID("\(2 + index)"), at: darkStart.addingTimeInterval(Double(10 + index * 5))))
        }
        for (index, command) in commands.enumerated() {
            entries.append(
                Sample.tool(arguments: ["command": .string(command)], outcome: .succeeded(output: ""),
                    id: EntryID("\(7 + index)"), at: darkStart.addingTimeInterval(Double(60 + index * 40))))
        }
        for (index, file) in ["src/theme.ts", "src/theme.test.ts"].enumerated() {
            entries.append(
                Sample.tool("edit", arguments: ["path": .string(file)], outcome: .succeeded(output: nil),
                    id: EntryID("\(14 + index)"), at: darkStart.addingTimeInterval(Double(340 + index * 10))))
        }
        if reply {
            entries.append(Sample.assistant(darkReply, id: "16", at: darkStart.addingTimeInterval(372)))
        } else {
            entries[entries.count - 1] = Sample.tool(
                "edit", arguments: ["path": .string("src/theme.test.ts")], outcome: .succeeded(output: nil), id: "15",
                at: darkStart.addingTimeInterval(372))
        }
        return entries
    }

    /// A second, short turn after the first.
    static let darkFollowUp: [Entry] = [
        Sample.user("Add a test for the manual override.", id: "17", at: darkStart.addingTimeInterval(600)),
        Sample.assistant("Added two tests in theme.test.ts. All 14 pass.", id: "18",
            at: darkStart.addingTimeInterval(700)),
    ]

    static let compactionMarker = Entry(
        id: "19", createdAt: darkStart.addingTimeInterval(590),
        body: .native(.init(nativeKind: "pi.compaction", payload: .object(["summary": .string("Earlier work")]))))

    // MARK: Fix the flaky keep-alive test

    static let flakyStart = Sample.ago(minutes: 2 + 5.0 / 60)

    static var answeredQuestion: Question {
        Sample.question(
            state: .answered(
                .init(
                    answers: [
                        ResolvedAnswer(questionIndex: 0, selected: ["node:test mock timers"], text: nil, notes: nil),
                        ResolvedAnswer(questionIndex: 1, selected: ["No, replace it"], text: nil, notes: nil),
                    ], globalNote: nil, decidedAt: Sample.ago(minutes: 0.5))))
    }

    static var flakySession: Session {
        Sample.session(
            id: "flaky-keep-alive", title: "Fix the flaky keep-alive test", run: .running("run-flaky"),
            repos: [retryRepo], questions: [answeredQuestion], updatedAt: Sample.now)
    }

    static var flakyEntries: [Entry] {
        let question = answeredQuestion
        let at = { (seconds: Double) in flakyStart.addingTimeInterval(seconds) }
        let bash = { (id: EntryID, command: String) in
            Sample.tool(arguments: ["command": .string(command)], outcome: .succeeded(output: ""), id: id, at: at(20))
        }
        return [
            Sample.user(
                "lifecycle.test.ts fails about one run in five under load. Make the keep-alive test deterministic.",
                id: "1", at: flakyStart),
            Sample.assistant(
                "The test waits on a real 15 s timer. I'll fake the clock and assert on the alarm instead.",
                reasoning: "The keep-alive test sleeps on a real timer.", id: "2", at: at(4)),
            Sample.tool("read", arguments: ["path": .string("test/lifecycle.test.ts")], outcome: .succeeded(output: nil),
                id: "3", at: at(10)),
            bash("4", "rg -n \"setTimeout\" test/lifecycle.test.ts"),
            bash("5", "pnpm test lifecycle --repeat 5"),
            bash("6", "git log --oneline -3 -- test/lifecycle.test.ts"),
            Sample.tool("ask_user_question", arguments: [:], outcome: .succeeded(output: nil), id: "7", at: at(40)),
            Sample.user(
                "Answered.", id: "8", at: at(90),
                followUp: .questionAnswer(
                    questionId: question.id,
                    pairs: [
                        .init(question: question.questions[0].question, answer: question.questions[0].options[0].label),
                        .init(question: question.questions[1].question, answer: question.questions[1].options[0].label),
                    ]
                )),
            Sample.assistant(nil, id: "9", at: at(100)),
            Sample.tool(
                arguments: ["command": .string("pnpm test lifecycle")], outcome: .running(output: nil), id: "10",
                at: Sample.now.addingTimeInterval(-3)),
        ]
    }

    // MARK: Helpers

    static func snapshot(_ session: Session, _ entries: [Entry], live: LiveState = .idle) -> Snapshot {
        Snapshot(
            conversationId: session.activeConversationId, session: session,
            history: HistoryResponse(entries: entries, nextCursor: nil), live: live)
    }

    /// A unified patch with this many added and removed lines.
    static func patch(added: Int, removed: Int) -> String {
        let header = ["--- a/proxy.ts", "+++ b/proxy.ts", "@@ -41,\(removed) +41,\(added) @@"]
        let lines = (0..<removed).map { "-  old line \($0)" } + (0..<added).map { "+  new line \($0)" }
        return (header + lines).joined(separator: "\n")
    }

    /// A reply with every kind of markdown a model writes, long enough to scroll, for the streaming sample.
    static let longReply: String = {
        let part = """
            ## What I changed

            The proxy now **retries a push** when GitHub answers `429` or a `5xx`. The wait doubles each time and \
            has *jitter*, so two sandboxes don't retry in step. See [`server/src/git/proxy.ts:42`](server/src/git/proxy.ts:42).

            1. Wrapped the upstream call in `retry()`
            2. Capped the total wait at **60 seconds**
            3. Left a push over 32 MiB alone: it is sent once

            ```ts
            return retry(() => fetch(url, init), {
              attempts: 4,
              baseMs: 250,
              retryOn: [429, 502, 503],
            })
            ```

            | Status | Retried | Why |
            | --- | --- | --- |
            | 429 | Yes | Rate limited |
            | 503 | Yes | GitHub is busy |
            | 403 | No | The token is wrong |

            > A push that fails four times answers 503, and the agent sees the real error.

            - Tests: `pnpm --filter server test proxy` passes, 6 of 6
            - Not done: the fetch path still has no retry


            """
        return String(repeating: part, count: 3)
    }()
}
#endif

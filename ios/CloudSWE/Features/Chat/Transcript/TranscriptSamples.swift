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
            edit("proxy.ts", "11", Sample.now.addingTimeInterval(-1), patch: patch(added: 4, removed: 1)),
            Sample.assistant(
                "Retries stop at three now, and each one is logged with its attempt number.", id: "12",
                at: Sample.now),
        ]
    }

    /// The steps, with the last command's outcome as given (running for 12 s, or unknown).
    static func retryEntries(last outcome: ToolOutcome = .running(output: nil)) -> [Entry] {
        let at = { (seconds: Double) in retryStart.addingTimeInterval(seconds) }
        return [
            Sample.user(id: "1", at: retryStart),
            Sample.assistant(reasoning: retryThought, id: "2", at: at(4)),
            read("git/proxy.ts", "3", at(10)),
            bash("rg -n \"push\" server/src/git", "4", at(20)),
            bash("git log --oneline -5 -- server/src/git/proxy.ts", "5", at(20)),
            bash("pnpm --filter server test proxy --list", "6", at(20)),
            Sample.assistant(retryBetween, id: "7", at: at(60)),
            edit("proxy.ts", "8", at(70), patch: patch(added: 38, removed: 6)),
            bash("pnpm --filter server test proxy", "9", Sample.now.addingTimeInterval(-12), outcome),
        ]
    }

    /// The retry turn, finished: its last command passed and the agent answered.
    static var retryDone: [Entry] {
        retryEntries(last: .succeeded(output: Sample.testOutput)) + [
            Sample.assistant(
                "Pushes now retry on a 429 up to three times, backing off 1 s, 2 s and 4 s. `proxy.test.ts` covers it.",
                id: "12", at: Sample.now)
        ]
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
        tools: [])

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
        let at = { (seconds: Int) in darkStart.addingTimeInterval(Double(seconds)) }
        let files = ["src/theme.ts", "src/scoreboard.tsx", "src/app.tsx", "src/theme.test.ts", "src/settings.tsx"]
        let commands = [
            "rg -n \"theme\" src", "pnpm test", "pnpm test theme", "pnpm lint", "pnpm build", "pnpm test", "git status",
        ]
        var entries = [
            Sample.user(
                "Add a dark mode to the scoreboard that follows the system setting, with a manual override.", id: "1",
                at: darkStart)
        ]
        entries += files.enumerated().map { read($1, EntryID("\(2 + $0)"), at(10 + $0 * 5)) }
        entries += commands.enumerated().map { bash($1, EntryID("\(7 + $0)"), at(60 + $0 * 40)) }
        entries += [
            edit("src/theme.ts", "14", at(340)), edit("src/theme.test.ts", "15", at(reply ? 350 : 372)),
        ]
        if reply { entries.append(Sample.assistant(darkReply, id: "16", at: at(372))) }
        return entries
    }

    /// A second, short turn after the first.
    static let darkFollowUp: [Entry] = [
        Sample.user("Add a test for the manual override.", id: "17", at: darkStart.addingTimeInterval(600)),
        Sample.assistant("Added two tests in theme.test.ts. All 14 pass.", id: "18",
            at: darkStart.addingTimeInterval(700)),
    ]

    static let compactionMarker = Entry(
        id: "19", createdAt: darkStart.addingTimeInterval(590), body: .compaction)

    // MARK: Fix the flaky keep-alive test

    static let flakyStart = Sample.ago(minutes: 2 + 5.0 / 60)

    static var answeredQuestion: Question {
        Sample.question(
            state: .answered(
                .init(
                    answers: [
                        ResolvedAnswer(questionIndex: 0, selected: ["node:test mock timers"], text: nil, notes: nil),
                        ResolvedAnswer(questionIndex: 1, selected: ["No, replace it"], text: nil, notes: nil),
                    ], globalNote: nil)))
    }

    /// What the server hands the agent for `answeredQuestion`.
    static let answerText = """
        User has answered your questions: "How should the test fake time?"="node:test mock timers". "Keep the old \
        real-timer test?"="No, replace it". You can now continue with the user's answers in mind.
        """

    static var flakySession: Session {
        Sample.session(
            id: "flaky-keep-alive", title: "Fix the flaky keep-alive test", run: .running("run-flaky"),
            repos: [retryRepo], questions: [answeredQuestion], updatedAt: Sample.now)
    }

    static var flakyEntries: [Entry] {
        let at = { (seconds: Double) in flakyStart.addingTimeInterval(seconds) }
        return [
            Sample.user(
                "lifecycle.test.ts fails about one run in five under load. Make the keep-alive test deterministic.",
                id: "1", at: flakyStart),
            Sample.assistant(
                "The test waits on a real 15 s timer. I'll fake the clock and assert on the alarm instead.",
                reasoning: "The keep-alive test sleeps on a real timer.", id: "2", at: at(4)),
            read("test/lifecycle.test.ts", "3", at(10)),
            bash("rg -n \"setTimeout\" test/lifecycle.test.ts", "4", at(20)),
            bash("pnpm test lifecycle --repeat 5", "5", at(20)),
            bash("git log --oneline -3 -- test/lifecycle.test.ts", "6", at(20)),
            Sample.tool("ask_user_question", arguments: [:], outcome: .succeeded(output: nil), id: "7", at: at(40)),
            Sample.user(answerText, id: "8", at: at(90), sent: nil),
            Sample.assistant(nil, id: "9", at: at(100)),
            bash("pnpm test lifecycle", "10", Sample.now.addingTimeInterval(-3), .running(output: nil)),
        ]
    }

    // MARK: Speed up the test suite

    static let suiteStart = Sample.ago(minutes: 9)

    static var subagentSession: Session {
        Sample.session(
            id: "speed-up-tests", title: "Speed up the test suite", run: .completed("run-suite"), repos: [retryRepo],
            updatedAt: Sample.now)
    }

    /// What the server hands the agent for a report.
    static func report(from title: String, _ text: String) -> String {
        "[Report of your subagent 5e0f2c1a-7d3b-4a86-9c55-0b1d2e3f4a5b (\"\(title)\")]\n\n\(text)"
    }

    static var subagentEntries: [Entry] {
        let at = { (seconds: Double) in suiteStart.addingTimeInterval(seconds) }
        let delegate = { (title: String, id: EntryID) in
            Sample.tool(
                "delegate_task", arguments: ["title": .string(title), "task": .string("Measure each file, then report.")],
                outcome: .succeeded(output: "Subagent is working on it. Its report will come to you."), id: id, at: at(8))
        }
        return [
            Sample.user("The test suite takes six minutes. Make it faster.", id: "1", at: suiteStart),
            Sample.assistant("I'll look at the server's tests and the app's side by side.", id: "2", at: at(6)),
            delegate("Time the server tests", "3"), delegate("Time the app tests", "4"),
            Sample.assistant("Both are at work. I'll go on when they report.", id: "5", at: at(12)),
            Sample.user(
                report(
                    from: "Time the server tests",
                    """
                    State: done

                    Its last message:
                    Two files take **four of the six minutes**:

                    - `lifecycle.test.ts` waits on real timers, 150 s
                    - `rewind.test.ts` makes a sandbox for each case, 95 s
                    """), id: "6", at: at(200), sent: nil),
            Sample.assistant("The server's share is clear: two files. I'm waiting for the app's.", id: "7", at: at(206)),
            Sample.user(
                report(from: "Time the app tests", "State: failed: The model provider is overloaded."), id: "8",
                at: at(260), sent: nil),
            Sample.assistant(
                "The app's subagent failed, so I timed those tests myself: 20 s in all. The two "
                    + "server files are where the time goes.", id: "9", at: at(330)),
        ]
    }

    // MARK: Train the ranking model

    static let commandStart = Sample.ago(minutes: 34)

    static func commandSession(run: RunState) -> Session {
        Sample.session(
            id: "train-ranking", title: "Train the ranking model", run: run, repos: [retryRepo], updatedAt: Sample.now)
    }

    /// What the server tells the agent of a command that went on in the background.
    static func commandNote(_ state: String, _ after: String, advice: String = "") -> String {
        """
        [Your background command 5e0f2c1a-7d3b-4a86-9c55-0b1d2e3f4a5b: \(state) after \(after)]

        Command: uv run train.py --epochs 12

        The end of its output:
        epoch 7/12  loss 0.4127
        epoch 8/12  loss 0.3981\(advice)
        """
    }

    static let commandAdvice =
        "\n\nYou are woken when it ends, or in 30 minutes. If it looks stuck, find out why, or stop it with bash_stop."

    static var commandEntries: [Entry] {
        let at = { (seconds: Double) in commandStart.addingTimeInterval(seconds) }
        return [
            Sample.user("Train the ranking model on the new data and tell me how it does.", id: "1", at: commandStart),
            Sample.tool(
                "bash", arguments: ["command": .string("uv run train.py --epochs 12")],
                outcome: .succeeded(output: "epoch 1/12  loss 0.8113"), id: "2", at: at(130)),
            Sample.assistant("Training runs now, about 4 minutes an epoch. I'll go on when it's done.", id: "3", at: at(134)),
            Sample.user(commandNote("running", "30 min", advice: commandAdvice), id: "4", at: at(1802), sent: nil),
            Sample.assistant("Epoch 8 of 12, and the loss still goes down.", id: "5", at: at(1808)),
        ]
    }

    // MARK: Helpers

    static func snapshot(_ session: Session, _ entries: [Entry], live: LiveState = .idle) -> Snapshot {
        Snapshot(
            conversationId: session.activeConversationId, session: session,
            history: HistoryResponse(entries: entries, nextCursor: nil), live: live)
    }

    private static func read(_ path: String, _ id: EntryID, _ date: Date) -> Entry {
        Sample.tool("read", arguments: ["path": .string(path)], outcome: .succeeded(output: nil), id: id, at: date)
    }

    private static func edit(_ path: String, _ id: EntryID, _ date: Date, patch: String? = nil) -> Entry {
        Sample.tool(
            "edit", arguments: ["path": .string(path)], outcome: .succeeded(output: nil), id: id,
            details: patch.map { .object(["patch": .string($0)]) }, at: date)
    }

    private static func bash(
        _ command: String, _ id: EntryID, _ date: Date, _ outcome: ToolOutcome = .succeeded(output: "")
    ) -> Entry {
        Sample.tool(arguments: ["command": .string(command)], outcome: outcome, id: id, at: date)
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

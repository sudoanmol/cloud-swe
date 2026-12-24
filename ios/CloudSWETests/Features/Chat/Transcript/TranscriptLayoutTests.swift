import Foundation
import Testing

@testable import CloudSWE

/// The transcript's rows for the sample chats, built from the same samples the gallery draws.
struct TranscriptLayoutTests {
    typealias S = TranscriptSamples

    private func rows(
        _ session: Session, _ entries: [Entry], live: LiveState = .idle, steers: [TranscriptSteer] = [],
        expanded: Set<String> = []
    ) -> [TranscriptRow.Content] {
        TranscriptLayout.rows(entries: entries, live: live, session: session, steers: steers, expanded: expanded)
            .map(\.content)
    }

    /// What the server writes when the person saves a key, or declines to.
    private let storedSecret = "The user stored the network secret STRIPE_KEY for api.stripe.com, files.stripe.com. "
        + "Commands you start from now on have STRIPE_KEY set to a placeholder; use it exactly like the real key."
    private let declinedSecret = "The user declined to provide the network secret STRIPE_KEY. Don't ask for it again "
        + "unless they bring it up."

    private func worked(_ seconds: Int) -> TranscriptRow.Content { .fold(.init(kind: .worked(seconds: seconds))) }

    // MARK: Groups

    private func tool(_ id: EntryID, _ name: String, _ arguments: [String: JSONValue] = [:], outcome: ToolOutcome = .succeeded(output: nil)) -> Entry {
        let at = S.retryStart.addingTimeInterval(Double(id.rawValue) ?? 0)
        return Sample.tool(name, arguments: arguments, outcome: outcome, id: id, at: at)
    }

    @Test func aFileReadTwiceCountsOnce() {
        let reads = [tool("2", "read", ["path": .string("a.ts")]), tool("3", "read", ["path": .string("a.ts")])]
        #expect(ToolGroupSummary.sentence(reads.compactMap(\.toolActivity).compactMap { ToolSummary($0) }) == "Read 1 file")
    }

    @Test func wordsAnAnswerOrAnUnknownOutcomeEndAGroup() {
        let answer = Sample.user(S.answerText, id: "5", sent: nil)
        let entries = [
            Sample.user(id: "1", at: S.retryStart),
            tool("2", "read"), tool("3", "bash"),
            Sample.assistant("Found it.", id: "4"),
            tool("6", "read"), tool("7", "bash"),
            answer,
            tool("8", "read"), tool("9", "bash"),
            tool("10", "bash", ["command": .string("pnpm test")], outcome: .uncertain(.init(operationId: "op", reason: "lost", output: nil))),
            tool("11", "read"), tool("12", "bash"),
        ]
        let kinds = rows(S.flakySession, entries).map { row -> String in
            switch row {
            case .group: "group"
            case .reply: "reply"
            case .answers: "answers"
            case .uncertain: "uncertain"
            case .user: "user"
            case .status: "status"
            case .fold: "fold"
            default: "other"
            }
        }
        #expect(kinds == ["user", "fold", "group", "reply", "group", "answers", "group", "uncertain", "group", "status"])
    }

    @Test func aThoughtStaysInsideItsGroupAndALoneCallShowsItself() throws {
        let entries = [
            Sample.user(id: "1", at: S.retryStart),
            Sample.assistant(nil, reasoning: "Read first.", id: "2"),
            tool("3", "read", ["path": .string("a.ts")]),
            Sample.assistant(nil, reasoning: "Now test.", id: "4"),
            tool("5", "bash", ["command": .string("pnpm test")]),
            Sample.assistant("Done.", id: "6"),
            tool("7", "read", ["path": .string("b.ts")]),
        ]
        let closed = TranscriptLayout.rows(entries: entries)
        #expect(closed.map(\.id) == ["u-1", "fold-1", "g-toolu_3", "r-6", "x-toolu_7", "status"])
        let open = TranscriptLayout.rows(entries: entries, expanded: ["g-toolu_3"])
        #expect(open.map(\.id) == ["u-1", "fold-1", "g-toolu_3", "t-2", "x-toolu_3", "t-4", "x-toolu_5", "r-6", "x-toolu_7", "status"])
        let call = try #require(open["x-toolu_5"]?.call)
        #expect(call.opens == "5" && !call.isLive)
    }

    @Test func theLiveTailGroupNamesWhatItIsDoingAndKeepsItsRowWhenACallCommits() throws {
        let running = Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_9")
        let entries = [Sample.user(id: "1", at: S.retryStart), tool("2", "read", ["path": .string("a.ts")])]
        let live = LiveState(message: nil, tools: [running])
        let rows = TranscriptLayout.rows(entries: entries, live: live, session: S.retrySession(), expanded: ["g-toolu_2"])
        let group = try #require(rows["g-toolu_2"]?.group)
        #expect(group.activity == "Running pnpm --filter server test proxy" && group.isLive)
        let call = try #require(rows["x-toolu_9"]?.call)
        #expect(call.isLive && call.opens == ToolDetail.liveID("toolu_9"))

        let thinking = LiveState(
            message: .init(createdAt: Sample.now, content: [.reasoning("**Checking the output**\n\nIt passed.")]),
            tools: [])
        let next = TranscriptLayout.rows(
            entries: entries + [tool("3", "bash", ["command": .string("pnpm test")])], live: thinking,
            session: S.retrySession())
        let after = try #require(next["g-toolu_2"]?.group)
        #expect(after.activity == "Thinking" && after.thought == "Checking the output")
    }

    @Test func aGroupSaysWhenItsLastCallFailed() throws {
        let failed = ToolOutcome.failed(.init(message: "exit 1", output: nil))
        let entries = [Sample.user(id: "1", at: S.retryStart), tool("2", "read"), tool("3", "bash", outcome: failed)]
        let group = try #require(rows(S.retrySession(), entries).lazy.compactMap(\.group).first)
        #expect(group.failed)
    }

    // MARK: Thoughts

    @Test func aThoughtReadsItsHeadingOrFirstSentence() {
        #expect(ThoughtLine.of(S.retryThought) == "Finding where pushes give up")
        #expect(ThoughtLine.of("The push path forwards once. Then it gives up.") == "The push path forwards once.")
        #expect(
            ThoughtLine.of("Read [`proxy.ts`](git/proxy.ts) and **retry** on `429`, *not* `403`") ==
                "Read proxy.ts and retry on 429, not 403")
        #expect(ThoughtLine.of("- Check `src/**` first") == "Check src/** first")
        #expect(ThoughtLine.of("") == "")
    }

    @Test func aThoughtOpensInPlaceOnlyWhenTheRowIsExpanded() throws {
        let closed = TranscriptLayout.rows(entries: S.retryEntries())
        let open = TranscriptLayout.rows(entries: S.retryEntries(), expanded: ["t-2"])
        let shut = try #require(closed["t-2"]?.thought)
        let opened = try #require(open["t-2"]?.thought)
        #expect(!shut.isExpanded && opened.isExpanded)
        #expect(opened.canExpand)
    }

    @Test func aRedactedThoughtDoesNotOpen() throws {
        let entries = [
            Sample.user(id: "1", at: S.retryStart),
            Sample.assistant(nil, reasoning: "", id: "2", at: S.retryStart.addingTimeInterval(4)),
        ]
        let rows = TranscriptLayout.rows(entries: entries)
        let thought = try #require(rows["t-2"]?.thought)
        #expect(thought.text.isEmpty && !thought.canExpand)
    }

    @Test func theLiveThoughtStreamsItsNewestBlock() throws {
        let live = LiveState(
            message: .init(createdAt: Sample.now, content: [.reasoning("First idea."), .reasoning("Second idea. More.")]),
            tools: [])
        let rows = TranscriptLayout.rows(
            entries: [Sample.user(id: "1", at: S.retryStart)], live: live, session: S.retrySession())
        let id = TranscriptBuilder.streamedID(Sample.now)
        let thought = try #require(rows[id]?.thought)
        #expect(thought.isLive && thought.line == "Second idea.")
        #expect(!thought.canExpand)
    }

    @Test func namesTheFirstPageOfAWebFetch() throws {
        func fetch(_ urls: [String]) throws -> ToolSummary {
            let entry = Sample.tool(
                "web_fetch", arguments: ["urls": .array(urls.map(JSONValue.string))], outcome: .succeeded(output: nil))
            guard case .tool(let tool) = entry.body else { throw CancellationError() }
            return try #require(ToolSummary(tool))
        }
        #expect(try fetch(["https://a.example/x"]).target == "https://a.example/x")
        #expect(try fetch(["https://a.example/x", "https://b.example"]).target == "https://a.example/x +1 more")
        #expect(try fetch([]).target == nil)
    }

    /// Its number is words, drawn in the text font; a command is code.
    @Test func aCommandThatOpenedAPullRequestSaysSo() throws {
        let opened = Sample.tool(
            arguments: ["command": .string("gh pr create --base main")],
            outcome: .succeeded(output: "Creating pull request\nhttps://github.com/sudoanmol/bubbles/pull/8\n"))
        let summary = try #require(opened.toolActivity.flatMap { ToolSummary($0) })
        #expect(summary.verb == "Opened pull request" && summary.target == "#8" && !summary.isTargetCode)
        let ran = Sample.tool(
            arguments: ["command": .string("gh pr view 8")],
            outcome: .succeeded(output: "https://github.com/sudoanmol/bubbles/pull/8"))
        #expect(ran.toolActivity.flatMap { ToolSummary($0) }?.verb == "Ran")
    }

    // MARK: Folds

    @Test func anOpenFoldShowsItsWorkInPlaceWithTheWordsBetween() throws {
        let done = S.retrySession(run: .completed("run-retry"))
        let rows = rows(done, S.retryDone, expanded: ["fold-1"])
        try #require(rows.count == 8)
        #expect(rows[1] == .fold(.init(kind: .worked(seconds: 108), isExpanded: true)))
        #expect(rows[2] == .thought(.init(text: S.retryThought, isLive: false)))
        let reads = try #require(rows[4].group)
        let edit = try #require(rows[6].group)
        #expect(!reads.isLive && !edit.isLive)
        // What the agent wrote between calls folds with the work and is still there when it opens.
        #expect(rows[3] == .reply("I'll find where the proxy forwards pushes, then wrap the upstream call in a bounded retry."))
        #expect(rows[5] == .reply(S.retryBetween))
        #expect(rows[7] == S.retryDone.last.flatMap(\.agentText).map { .reply($0) })

        let closed = self.rows(done, S.retryDone)
        #expect(closed == [rows[0], worked(108), rows[7]])
    }

    @Test func aStoppedRunKeepsLastWordsOutsideTheFold() {
        let stopped = S.retrySession(run: .cancelled("run-retry"))
        let rows = rows(stopped, S.retryEntries(last: .interrupted(.init(reason: "cancelled", output: nil))))
        let fold = TranscriptRow.Fold(kind: .stopped(seconds: 96))
        // The agent's last words before the stop stay out of the fold, as an answer would.
        #expect(rows == [.user(text: Sample.user().userText, images: []), .fold(fold), .reply(S.retryBetween)])
    }

    @Test func theRunningTurnTicksAndFoldsUnderTheSameRowWhenItEnds() throws {
        let running = TranscriptLayout.rows(entries: S.retryEntries())
        let line = try #require(running.first { if case .fold = $0.content { true } else { false } })
        #expect(line.content == .fold(.init(kind: .working(since: S.retryStart))))
        #expect(!TranscriptRow.Fold(kind: .working(since: S.retryStart)).canExpand)

        let done = TranscriptLayout.rows(entries: S.retryDone, live: .idle, session: S.retrySession(run: .completed("run-retry")))
        #expect(done.first { if case .fold = $0.content { true } else { false } }?.id == line.id)
    }

    @Test func saysThinkingOnlyWhenNothingElseShowsWork() {
        let between = S.retryEntries(last: .succeeded(output: ""))
        #expect(rows(S.retrySession(), between).last == .status(.thinking))
        // A thought or a reply streaming says it already.
        #expect(rows(S.retrySession(), between, live: S.thinkingLive).last != .status(.thinking))
        #expect(rows(S.retrySession(), between, live: Sample.live("Running the tests.", tools: [])).last == .reply("Running the tests."))
    }

    @Test func aPromptSitsCloseToItsAnswerAndWorkSitsTight() {
        let gap = ChatScreen.gap
        let rows = TranscriptLayout.rows(
            entries: S.darkEntries() + S.darkFollowUp, live: .idle, session: S.darkSession(), expanded: ["fold-1"])
        let prompt = rows[0], fold = rows[1], work = rows[2], answer = rows[rows.count - 3], next = rows[rows.count - 2]
        #expect(gap(fold, prompt) == DSSpacing.md)
        #expect(gap(work, fold) == DSSpacing.sm)
        #expect(gap(next, answer) == DSSpacing.xxl)
        #expect(gap(answer, rows[rows.count - 4]) == DSSpacing.lg)
    }

    @Test func anotherAgentsMessageIsAQuietRowThatOpens() {
        let note = { (message: String) in AgentNote(message: message).map { [$0.title, $0.text] } }
        let sender = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
        #expect(note("[Report of your subagent \(sender) (\"Fix (it) \"now\"\")]\n\nState: done\n\nIts last message:\nFixed.")
            == ["Report from Fix (it) \"now\"", "Fixed."])
        #expect(note("[Report of your subagent \(sender)]\n\nState: failed: No key") == ["Report from a subagent", "State: failed: No key"])
        #expect(note("[Report of your subagent \(sender)]\n\nState: done") == ["Report from a subagent", ""])
        #expect(note("[Task from session \(sender) (\"Ship it\")]\n\nRun the tests.\n\nYou are a subagent: you work for the agent.")
            == ["Task from Ship it", "Run the tests."])
        #expect(note("[From session \(sender) (\"Ship it\")]: Which branch?") == ["Message from Ship it", "Which branch?"])
        #expect(note("[Report of your subagent is missing]") == nil)

        let rows = TranscriptLayout.rows(
            entries: S.subagentEntries, live: .idle, session: S.subagentSession, expanded: ["u-6"])
        let notes = rows.compactMap { row in if case .note(let note) = row.content { note } else { nil } }
        #expect(notes.map(\.title) == ["Report from Time the server tests", "Report from Time the app tests"])
        #expect(notes.map(\.isExpanded) == [true, false])

        // The person can write the same words themselves, and then it is their message.
        let typed = Sample.user(S.report(from: "x", "State: done"), id: "1", at: S.suiteStart)
        #expect(TranscriptLayout.rows(entries: [typed]).allSatisfy { if case .note = $0.content { false } else { true } })
    }

    @Test func aCommandThatWakesTheAgentIsAQuietRowThatOpens() {
        let note = { (message: String) in AgentNote(message: message).map { [$0.title, $0.text] } }
        let text = "~~~~\nuv run train.py --epochs 12\n\nepoch 7/12  loss 0.4127\nepoch 8/12  loss 0.3981\n~~~~"
        #expect(note(S.commandNote("exited with code 0", "41 min")) == ["Command finished after 41 min", text])
        #expect(note(S.commandNote("exited with code 2", "90 s")) == ["Command exited with code 2 after 90 s", text])
        #expect(
            note(S.commandNote("running", "30 min", advice: S.commandAdvice)) == ["Command still running after 30 min", text])
        let id = "5e0f2c1a-7d3b-4a86-9c55-0b1d2e3f4a5b"
        #expect(
            note("[Your background command \(id): exited with code 0 after 3 min]\n\nCommand: sleep 180\n\nIt has written nothing.")
                == ["Command finished after 3 min", "~~~~\nsleep 180\n\nIt has written nothing.\n~~~~"])
        #expect(AgentNote(message: S.commandNote("exited with code 0", "41 min"))?.source == .command)
    }

    @Test func showsAnAnswerAsQuestionAndAnswerPairs() {
        let answers = rows(S.flakySession, S.flakyEntries).compactMap { row -> [QuestionAnswers.Pair]? in
            if case .answers(let pairs) = row { pairs } else { nil }
        }
        #expect(
            answers == [
                [
                    .init(question: "How should the test fake time?", answer: "node:test mock timers"),
                    .init(question: "Keep the old real-timer test?", answer: "No, replace it"),
                ]
            ])
    }

    @Test func keepsTheAnswersInAFinishedTurn() throws {
        let session = Sample.session(
            id: "flaky-keep-alive", title: "Fix the flaky keep-alive test", run: .completed("run-flaky"),
            repos: [S.retryRepo], questions: S.flakySession.questions, updatedAt: Sample.now)
        let entries = S.flakyEntries.dropLast() + [
            Sample.assistant("The keep-alive test uses mock timers now.", id: "11", at: Sample.now),
        ]
        let rows = rows(session, Array(entries))
        try #require(rows.count == 5)
        // Each run before and after the answer keeps its last words: why it stopped to ask, then the answer.
        guard case .user = rows[0], case .fold = rows[1] else { Issue.record("no question or line: \(rows)"); return }
        #expect(rows[2] == .reply("The test waits on a real 15 s timer. I'll fake the clock and assert on the alarm instead."))
        #expect(
            rows[3] == .answers([
                .init(question: "How should the test fake time?", answer: "node:test mock timers"),
                .init(question: "Keep the old real-timer test?", answer: "No, replace it"),
            ]))
        #expect(rows[4] == .reply("The keep-alive test uses mock timers now."))
    }

    @Test func showsASecretsOutcomeInTheTurnThatAskedNotAsThePersonsMessage() throws {
        let session = Sample.session(
            id: "secret", title: "Charge the test card", run: .completed("run-secret"), repos: [S.retryRepo])
        let entries = [
            Sample.user("Charge the test card.", id: "1", at: Sample.ago(minutes: 3)),
            Sample.tool("request_network_secret", arguments: [:], outcome: .succeeded(output: nil), id: "2",
                at: Sample.ago(minutes: 2.9)),
            Sample.assistant("I've asked you for STRIPE_KEY.", id: "3", at: Sample.ago(minutes: 2.8)),
            Sample.user(storedSecret, id: "4", at: Sample.ago(minutes: 1), sent: nil),
            Sample.assistant("Charged the test card.", id: "5", at: Sample.now),
        ]
        let rows = rows(session, entries)
        // The run before the secret folds its 12 s and keeps why it stopped; the run after it did no work.
        #expect(
            rows == [
                .user(text: "Charge the test card.", images: []),
                worked(12),
                .reply("I've asked you for STRIPE_KEY."),
                .answers([.init(question: "STRIPE_KEY", answer: "Saved for api.stripe.com, files.stripe.com")]),
                .reply("Charged the test card."),
            ])
    }

    @Test func theRunningClockSkipsTheWaitForAnAnswer() {
        let answer = Sample.user(declinedSecret, id: "4", at: Sample.ago(minutes: 1), sent: nil)
        let turn = [
            Sample.user("Charge the test card.", id: "1", at: Sample.ago(minutes: 3)),
            Sample.assistant("I've asked you for STRIPE_KEY.", id: "3", at: Sample.ago(minutes: 2.8)),
            answer,
        ]
        #expect(TranscriptTiming.clockStart(of: turn) == answer.createdAt.addingTimeInterval(-12))
    }

    @Test func secretOutcomesMatchAndParseOnlyServerText() {
        let stored = "The user stored the network secret A for x.com. Commands you start from now on have A set to a "
            + "placeholder; use it exactly like the real key."
        #expect(SecretRequestOutcomes.pair(for: stored) == .init(question: "A", answer: "Saved for x.com"))
        #expect(SecretRequestOutcomes.pair(for: declinedSecret) == .init(question: "STRIPE_KEY", answer: "Declined"))
        let allowed = "The user allowed the network secret STRIPE_KEY for x.com, y.com. Commands you start from now on can "
            + "use it there; use it exactly like the real key."
        #expect(
            SecretRequestOutcomes.pair(for: allowed) == .init(question: "STRIPE_KEY", answer: "Allowed for x.com, y.com"))
        let refused = "The user declined to allow the network secret STRIPE_KEY for x.com. Don't ask for it again unless "
            + "they bring it up."
        #expect(SecretRequestOutcomes.pair(for: refused) == .init(question: "STRIPE_KEY", answer: "Declined"))
        #expect(SecretRequestOutcomes.pair(for: "The user stored the network secret STRIPE_KEY for me.") == nil)
        #expect(SecretRequestOutcomes.pair(for: "The user stored the network secret in the wrong place, fix it.") == nil)
        #expect(SecretRequestOutcomes.pair(for: "Add a retry.") == nil)
    }

    @Test func endsAFailedRunWithItsFailure() {
        let rows = rows(S.darkSession(run: Sample.failure(.auth, message: "", run: "run-dark")), S.darkEntries(reply: false))
        #expect(rows.last == .failure(.key))
        #expect(rows.contains(worked(372)))
    }

    @Test func timesAFinishedTurnByItsMessagesAndTools() {
        // After an edit the server writes a notice into the turn with a time older than the turn's first message.
        let notice = Entry(
            id: "17", createdAt: S.darkStart.addingTimeInterval(-3), body: .notice)
        let rows = rows(S.darkSession(), S.darkEntries() + [notice])
        #expect(rows.contains(worked(372)))
    }

    @Test func marksWhereEarlierMessagesWereSummarised() {
        let rows = rows(S.darkSession(), S.darkEntries() + [S.compactionMarker] + S.darkFollowUp)
        let summarised = rows.firstIndex(of: .summarised)
        #expect(summarised == 3)
        #expect(rows.last == .reply("Added two tests in theme.test.ts. All 14 pass."))
    }

    @Test func statusLineReflectsUncertainCompactingAndRetryingStates() {
        let uncertain = S.retrySession(
            run: .uncertain(.init(runId: "run-retry", operationId: "op-1", reason: "restarted")))
        let uncertainRows = rows(
            uncertain, S.retryEntries(last: .uncertain(.init(operationId: "op-2", reason: "restarted", output: nil))))
        #expect(uncertainRows.suffix(2) == [.uncertain(command: "pnpm --filter server test proxy"), .status(.checking)])

        #expect(rows(S.retrySession(compaction: CompactionState()), S.retryEntries()).last == .status(.compacting))

        let waiting = RunState.waiting(.init(runId: "run-dark", for: Open(.subagents)))
        let waitingRows = rows(S.darkSession(run: waiting), S.darkEntries())
        #expect(waitingRows.last == .status(.waiting(Open(.subagents))))
        #expect(waitingRows.contains(worked(372)))

        let next = Sample.now.addingTimeInterval(24)
        let retrying = RunState.retrying(.init(runId: "run-retry", code: Open(.rateLimited), message: "", nextAttemptAt: next))
        #expect(rows(S.retrySession(run: retrying), S.retryEntries()).last == .status(.retrying(Open(.rateLimited), at: next)))
    }

    @Test func showsTheStreamingAnswerAndLiveToolsAfterTheHistory() throws {
        let live = Sample.live(
            "Running the proxy tests now.",
            tools: [Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_live")])
        let rows = TranscriptLayout.rows(
            entries: [Sample.user(id: "1", at: S.retryStart)], live: live, session: S.retrySession())
        // The running call shimmers at the bottom, so no "Thinking" line follows it.
        let answer = TranscriptBuilder.streamedID(try #require(live.message).createdAt)
        #expect(rows.map { $0.id } == ["u-1", "fold-1", answer, "x-toolu_live"])
        let call = try #require(rows.last?.content.call)
        #expect(call.isLive && call.summary.activeText == "Running pnpm --filter server test proxy")
    }

    /// The header says that the sandbox is starting. The transcript says only what waits for it.
    @Test func aCallSaysItWaitsWhileTheSandboxStarts() {
        func words(_ tool: ToolActivity, workspace: Workspace.State = .starting) -> String? {
            let rows = TranscriptLayout.rows(
                entries: [Sample.user(id: "1", at: S.retryStart)], live: Sample.live(tools: [tool]),
                session: S.retrySession(workspace: workspace))
            return rows.last?.content.call?.summary.activeText
        }
        let command = Sample.toolActivity(outcome: .running(output: nil))
        #expect(words(command) == "Waiting to run pnpm --filter server test proxy")
        #expect(words(command, workspace: .running) == "Running pnpm --filter server test proxy")
        // It has begun: a sandbox that slept in the middle of it is being woken.
        #expect(words(Sample.toolActivity(outcome: .running(output: "1 of 14"))) == "Running pnpm --filter server test proxy")
        // A web search runs without the sandbox.
        let search = Sample.toolActivity(
            "web_search", arguments: ["query": .string("git proxy")], outcome: .running(output: nil))
        #expect(words(search) == "Searching the web for git proxy")
    }

    @Test func aStartingSandboxAddsNoLineToTheChat() {
        let session = S.retrySession(workspace: .starting)
        let message = [Sample.user(id: "1", at: S.retryStart)]
        #expect(rows(session, message).last == .status(.thinking))
        let answering = TranscriptLayout.rows(
            entries: message, live: Sample.live("A mutex is a lock.", tools: []), session: session)
        #expect(answering.last?.content == .reply("A mutex is a lock."))
    }

    @Test func showsTheLiveAnswerUnderASummaryMadeDuringTheRun() throws {
        // The server summarises after it takes the person's message and before it asks the model, so the marker comes last.
        let live = Sample.live("Running the proxy tests now.", tools: [])
        let rows = TranscriptLayout.rows(
            entries: [Sample.user(id: "1", at: S.retryStart), S.compactionMarker], live: live,
            session: S.retrySession())
        let answer = TranscriptBuilder.streamedID(try #require(live.message).createdAt)
        let summarised = rows.firstIndex { $0.content == .summarised }
        #expect(summarised == 1)
        #expect(rows.first?.id == "u-1")
        #expect(rows.dropFirst(2).first?.id == answer)
    }

    /// A long answer that changed rows when it committed left the transcript blank: the scroll view dropped the only row
    /// it had drawn for an estimate (ANM-63). Its words keep one row from the first streamed word to the end of the turn.
    @Test func aStreamedAnswerKeepsItsRowWhenItCommitsAndTheTurnEnds() throws {
        let start = S.retryStart.addingTimeInterval(30)
        let prompt = Sample.user(id: "1", at: S.retryStart)
        let call = Sample.tool(id: "2", at: S.retryStart.addingTimeInterval(5))
        let streaming = Sample.live("All 214 tests pass.", tools: [], at: start)
        let running = S.retrySession(run: .running("run-1"))
        let live = TranscriptLayout.rows(entries: [prompt, call], live: streaming, session: running)
        let id = TranscriptBuilder.streamedID(start)
        #expect(live.contains { $0.id == id })

        // The entry arrives before the live layer that drops it: one row, not the answer twice.
        let answer = Sample.assistant("All 214 tests pass.", id: "3", at: start)
        let streamed: [EntryID: Date] = ["3": start]
        let committed = TranscriptLayout.rows(
            entries: [prompt, call, answer], live: streaming, session: running, streamed: streamed)
        #expect(committed.filter { if case .reply = $0.content { true } else { false } }.map(\.id) == [id])

        let finished = TranscriptLayout.rows(
            entries: [prompt, call, answer], live: .idle, session: S.retrySession(run: .completed("run-1")),
            streamed: streamed)
        #expect(finished.last?.id == id)
        // An answer this app didn't watch stream keeps its entry's row.
        let opened = TranscriptLayout.rows(
            entries: [prompt, call, answer], live: .idle, session: S.retrySession(run: .completed("run-1")))
        #expect(opened.last?.id == "r-3")
    }

    @Test func hidesTodoAndQuestionToolsFromTheSteps() {
        let entries = [
            Sample.user(id: "1", at: S.retryStart),
            Sample.tool("todo", arguments: [:], outcome: .succeeded(output: nil), id: "2", at: S.retryStart),
            Sample.tool("ask_user_question", arguments: [:], outcome: .succeeded(output: nil), id: "3", at: S.retryStart),
        ]
        #expect(rows(S.retrySession(), entries).allSatisfy { if case .tool = $0 { false } else { true } })
    }

    // MARK: Try again

    @Test func tryAgainSendsThePersonsNewestMessageAndIgnoresConversationsWithoutOne() {
        let images: [AttachmentID] = ["img-1", "img-2"]
        let entries = [
            Sample.user("First ask.", id: "1"),
            Sample.assistant("Done.", id: "2"),
            Sample.user("Now add a test.", id: "3", images: images),
            Sample.assistant("Working on it.", id: "4"),
        ]
        #expect(TranscriptLayout.retryMessage(in: entries) == RetryMessage(text: "Now add a test.", images: images))
        #expect(TranscriptLayout.retryMessage(in: [Sample.assistant("Hello.", id: "1")]) == nil)
    }

    @Test func tryAgainNeverResendsAnInstructionBeforeAnAnswerOrSecretOutcome() {
        // The answer started the failed run, so the older instruction is finished work: the caller sends "Try again.".
        #expect(TranscriptLayout.retryMessage(in: S.flakyEntries) == nil)
        for outcome in [storedSecret, declinedSecret] {
            let entries = [
                Sample.user("Charge the test card.", id: "1"),
                Sample.assistant("I need a Stripe key.", id: "2"),
                Sample.user(outcome, id: "3", sent: nil),
                Sample.assistant("Working on it.", id: "4"),
            ]
            #expect(TranscriptLayout.retryMessage(in: entries) == nil)
        }
    }

    @Test func tryAgainSendsThePersonsMessageWrittenAfterAnAnswer() {
        let entries = S.flakyEntries + [Sample.user("Use fake timers.", id: "11")]
        #expect(TranscriptLayout.retryMessage(in: entries) == RetryMessage(text: "Use fake timers.", images: []))
    }

    @Test func aStopSaysSoUntilTheRunEnds() {
        #expect(rows(S.retrySession(run: .cancelling("run-retry")), S.retryEntries()).last == .status(.stopping))
    }
}

extension TranscriptLayout {
    /// The rows built from nothing.
    static func rows(
        entries: [Entry], live: LiveState = .idle, session: Session? = TranscriptSamples.retrySession(),
        steers: [TranscriptSteer] = [], expanded: Set<String> = [], streamed: [EntryID: Date] = [:]
    ) -> [TranscriptRow] {
        TranscriptRows().rows(
            entries: entries, live: live, session: session, steers: steers, expanded: expanded, streamed: streamed)
    }
}

extension [TranscriptRow] {
    subscript(id: String) -> TranscriptRow.Content? { first { $0.id == id }?.content }
}

extension TranscriptRow.Content {
    var group: TranscriptRow.ToolGroup? { if case .group(let group) = self { group } else { nil } }
    var call: TranscriptRow.Call? { if case .tool(let call) = self { call } else { nil } }
    var thought: TranscriptRow.Thought? { if case .thought(let thought) = self { thought } else { nil } }
}

extension Entry {
    var toolActivity: ToolActivity? {
        if case .tool(let tool) = body { tool } else { nil }
    }

    var agentText: String? {
        if case .message(let message) = body { message.content.text } else { nil }
    }

    var userText: String { agentText ?? "" }
}

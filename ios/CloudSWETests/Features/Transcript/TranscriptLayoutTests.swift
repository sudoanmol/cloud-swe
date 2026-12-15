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

    private func worked(_ seconds: Int) -> TranscriptRow.Content { .fold(.init(kind: .worked(seconds: seconds))) }

    @Test func showsEveryStepOfTheRunningTurn() throws {
        let rows = rows(S.retrySession(), S.retryEntries())
        try #require(rows.count == 7)
        #expect(rows[0] == .user(text: Sample.user().userText, images: []))
        // The turn's clock ticks where its work starts, under the ID its fold gets when the turn ends.
        #expect(rows[1] == .fold(.init(kind: .working(since: S.retryStart))))
        #expect(rows[2] == .thought(.init(text: S.retryThought, isLive: false)))
        #expect(rows[3] == .reply("I'll find where the proxy forwards pushes, then wrap the upstream call in a bounded retry."))
        guard case .group(let reads) = rows[4] else { Issue.record("no group of reads: \(rows)"); return }
        #expect(reads.summary == "Read 1 file and ran 3 commands" && reads.count == 4 && !reads.isLive)
        #expect(rows[5] == .reply(S.retryBetween))
        // The live group shimmers with what it is doing, so no "Thinking" line follows it.
        guard case .group(let edit) = rows[6] else { Issue.record("no live group: \(rows)"); return }
        #expect(edit.summary == "Changed 1 file and ran 1 command")
        #expect(edit.activity == "Running pnpm --filter server test proxy" && edit.isLive)
    }

    // MARK: Groups

    private func tool(_ id: EntryID, _ name: String, _ arguments: [String: JSONValue] = [:], outcome: ToolOutcome = .succeeded(output: nil)) -> Entry {
        ToolCallSamples.tool(id, at: S.retryStart.addingTimeInterval(Double(id.rawValue) ?? 0), name, arguments, outcome: outcome)
    }

    private func calls(_ names: [String]) -> [ToolActivity] {
        names.enumerated().compactMap { index, name in
            let path: [String: JSONValue] = ["path": .string("file\(index).ts")]
            return tool(EntryID("\(index + 2)"), name, name == "read" || name == "edit" ? path : [:]).toolActivity
        }
    }

    @Test func aGroupNamesItsTwoLeadingKindsAndCountsTheRest() {
        #expect(ToolGroupSummary.sentence(calls(["read", "read", "read", "bash", "bash"])) == "Read 3 files and ran 2 commands")
        #expect(ToolGroupSummary.sentence(calls(["grep", "grep"])) == "Searched code 2 times")
        // Commands and edits come before reads; what isn't named is counted, in the order the kinds first happened.
        #expect(
            ToolGroupSummary.sentence(calls(["read", "grep", "edit", "bash", "web_search"])) ==
                "Changed 1 file, ran 1 command, and performed 3 other actions")
        #expect(ToolGroupSummary.sentence(calls(["read", "web_search", "git"])) == "Read 1 file, searched the web 1 time, and performed 1 other action")
    }

    @Test func aFileReadTwiceCountsOnce() {
        let reads = [tool("2", "read", ["path": .string("a.ts")]), tool("3", "read", ["path": .string("a.ts")])]
        #expect(ToolGroupSummary.sentence(reads.compactMap(\.toolActivity)) == "Read 1 file")
    }

    @Test func wordsAnAnswerOrAnUnknownOutcomeEndAGroup() {
        guard case .answered(let answered) = S.answeredQuestion.state else { Issue.record("no answer"); return }
        let answer = Sample.user(QuestionAnswers.message(for: S.answeredQuestion.questions, answered), id: "5")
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
        let closed = TranscriptLayout.rows(entries: entries, live: .idle, session: S.retrySession())
        #expect(closed.map(\.id) == ["u-1", "fold-1", "g-toolu_3", "r-6", "x-toolu_7", "status"])
        let open = TranscriptLayout.rows(entries: entries, live: .idle, session: S.retrySession(), expanded: ["g-toolu_3"])
        #expect(open.map(\.id) == ["u-1", "fold-1", "g-toolu_3", "t-2", "x-toolu_3", "t-4", "x-toolu_5", "r-6", "x-toolu_7", "status"])
        guard case .tool(let call) = try #require(open.first { $0.id == "x-toolu_5" }).content else {
            Issue.record("no call row"); return
        }
        #expect(call.opens == "5" && !call.isLive)
    }

    @Test func theLiveTailGroupNamesWhatItIsDoingAndKeepsItsRowWhenACallCommits() throws {
        let running = Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_9")
        let entries = [Sample.user(id: "1", at: S.retryStart), tool("2", "read", ["path": .string("a.ts")])]
        let live = LiveState(message: nil, tools: [running], toolsTruncated: false)
        let rows = TranscriptLayout.rows(entries: entries, live: live, session: S.retrySession(), expanded: ["g-toolu_2"])
        guard case .group(let group) = try #require(rows.first { $0.id == "g-toolu_2" }).content else {
            Issue.record("no live group: \(rows)"); return
        }
        #expect(group.activity == "Running pnpm --filter server test proxy" && group.isLive)
        guard case .tool(let call) = try #require(rows.first { $0.id == "x-toolu_9" }).content else {
            Issue.record("no live call row"); return
        }
        #expect(call.isLive && call.opens == ToolDetail.liveID("toolu_9"))

        let thinking = LiveState(
            message: .init(createdAt: Sample.now, content: [.reasoning("**Checking the output**\n\nIt passed.")]),
            tools: [], toolsTruncated: false)
        let next = TranscriptLayout.rows(
            entries: entries + [tool("3", "bash", ["command": .string("pnpm test")])], live: thinking,
            session: S.retrySession())
        guard case .group(let after) = try #require(next.first { $0.id == "g-toolu_2" }).content else {
            Issue.record("no group: \(next)"); return
        }
        #expect(after.activity == "Thinking" && after.thought == "Checking the output")
    }

    @Test func aGroupSaysWhenItsLastCallFailed() throws {
        let failed = ToolOutcome.failed(.init(message: "exit 1", output: nil))
        let entries = [Sample.user(id: "1", at: S.retryStart), tool("2", "read"), tool("3", "bash", outcome: failed)]
        guard case .group(let group) = try #require(rows(S.retrySession(), entries).first { if case .group = $0 { true } else { false } }) else {
            Issue.record("no group"); return
        }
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
        let closed = TranscriptLayout.rows(entries: S.retryEntries(), live: .idle, session: S.retrySession())
        let open = TranscriptLayout.rows(
            entries: S.retryEntries(), live: .idle, session: S.retrySession(), expanded: ["t-2"])
        guard case .thought(let shut) = try #require(closed.first { $0.id == "t-2" }).content,
            case .thought(let opened) = try #require(open.first { $0.id == "t-2" }).content
        else { Issue.record("no thought rows"); return }
        #expect(!shut.isExpanded && opened.isExpanded)
        #expect(opened.canExpand && opened.label == "Thought")
    }

    @Test func aRedactedThoughtSaysThoughtAndDoesNotOpen() throws {
        let entries = [
            Sample.user(id: "1", at: S.retryStart),
            Sample.assistant(nil, reasoning: "", id: "2", at: S.retryStart.addingTimeInterval(4)),
        ]
        let rows = TranscriptLayout.rows(entries: entries, live: .idle, session: S.retrySession())
        guard case .thought(let thought) = try #require(rows.first { $0.id == "t-2" }).content else {
            Issue.record("no thought row"); return
        }
        #expect(thought.text.isEmpty && thought.label == "Thought" && !thought.canExpand)
    }

    @Test func theLiveThoughtStreamsItsNewestBlock() throws {
        let live = LiveState(
            message: .init(createdAt: Sample.now, content: [.reasoning("First idea."), .reasoning("Second idea. More.")]),
            tools: [], toolsTruncated: false)
        let rows = TranscriptLayout.rows(
            entries: [Sample.user(id: "1", at: S.retryStart)], live: live, session: S.retrySession())
        guard case .thought(let thought) = try #require(rows.first { $0.id == "live-message" }).content else {
            Issue.record("no live thought"); return
        }
        #expect(thought.isLive && thought.label == "Thinking" && thought.line == "Second idea.")
        #expect(!thought.canExpand)
    }

    @Test func namesTheFirstPageOfAWebFetch() throws {
        func fetch(_ urls: [String]) throws -> ToolSummary {
            let entry = ToolCallSamples.tool(
                "1", at: Sample.now, "web_fetch", ["urls": .array(urls.map(JSONValue.string))],
                outcome: .succeeded(output: nil))
            guard case .tool(let tool) = entry.body else { throw CancellationError() }
            return try #require(ToolSummary(tool))
        }
        #expect(try fetch(["https://a.example/x"]).target == "https://a.example/x")
        #expect(try fetch(["https://a.example/x", "https://b.example"]).target == "https://a.example/x +1 more")
        #expect(try fetch([]).target == nil)
    }

    /// A web search's query is words, drawn in the text font; every other target is code.
    @Test func aCommandThatOpenedAPullRequestSaysSo() throws {
        let opened = ToolCallSamples.tool(
            "1", at: Sample.now, "bash", ["command": .string("gh pr create --base main")],
            outcome: .succeeded(output: "Creating pull request\nhttps://github.com/sudoanmol/bubbles/pull/8\n"))
        let summary = try #require(opened.toolActivity.flatMap(ToolSummary.init))
        #expect(summary.verb == "Opened pull request" && summary.target == "#8" && !summary.isTargetCode)
        let ran = ToolCallSamples.tool(
            "2", at: Sample.now, "bash", ["command": .string("gh pr view 8")],
            outcome: .succeeded(output: "https://github.com/sudoanmol/bubbles/pull/8"))
        #expect(ran.toolActivity.flatMap(ToolSummary.init)?.verb == "Ran")
    }

    @Test func onlyAWebSearchQueryIsNotCode() throws {
        func summary(_ name: String, _ arguments: [String: JSONValue]) throws -> ToolSummary {
            let entry = ToolCallSamples.tool("1", at: Sample.now, name, arguments, outcome: .succeeded(output: nil))
            guard case .tool(let tool) = entry.body else { throw CancellationError() }
            return try #require(ToolSummary(tool))
        }
        #expect(try !summary("web_search", ["query": .string("swiftui custom font weight")]).isTargetCode)
        #expect(try summary("read", ["path": .string("git/proxy.ts")]).isTargetCode)
        #expect(try summary("grep", ["pattern": .string("retry\\(")]).isTargetCode)
        #expect(try summary("web_fetch", ["urls": .array([.string("https://a.example")])]).isTargetCode)
    }

    // MARK: Folds

    @Test func foldsAFinishedTurnsWorkAboveItsReply() {
        #expect(
            rows(S.darkSession(), S.darkEntries()) == [
                .user(
                    text: "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
                    images: []),
                worked(372),
                .reply(S.darkReply),
            ])
        #expect(TranscriptRow.Fold(kind: .worked(seconds: 134)).label(now: Sample.now) == "Worked for 2m 14s")
    }

    @Test func anOpenFoldShowsItsWorkInPlaceWithTheWordsBetween() throws {
        let done = S.retrySession(run: .completed("run-retry"))
        let rows = rows(done, S.retryDone, expanded: ["fold-1"])
        try #require(rows.count == 8)
        #expect(rows[1] == .fold(.init(kind: .worked(seconds: 108), isExpanded: true)))
        #expect(rows[2] == .thought(.init(text: S.retryThought, isLive: false)))
        guard case .group(let reads) = rows[4], case .group(let edit) = rows[6] else { Issue.record("no groups: \(rows)"); return }
        #expect(reads.summary == "Read 1 file and ran 3 commands" && !reads.isLive)
        #expect(edit.summary == "Changed 1 file and ran 1 command" && !edit.isLive)
        // What the agent wrote between calls folds with the work and is still there when it opens.
        #expect(rows[3] == .reply("I'll find where the proxy forwards pushes, then wrap the upstream call in a bounded retry."))
        #expect(rows[5] == .reply(S.retryBetween))
        #expect(rows[7] == S.retryDone.last.flatMap(\.agentText).map { .reply($0) })

        let closed = self.rows(done, S.retryDone)
        #expect(closed == [rows[0], worked(108), rows[7]])
    }

    @Test func aStoppedRunSaysThePersonStoppedIt() {
        let stopped = S.retrySession(run: .cancelled("run-retry"))
        let rows = rows(stopped, S.retryEntries(last: .interrupted(.init(reason: "cancelled", output: nil))))
        let fold = TranscriptRow.Fold(kind: .stopped(seconds: 96))
        // The agent's last words before the stop stay out of the fold, as an answer would.
        #expect(rows == [.user(text: Sample.user().userText, images: []), .fold(fold), .reply(S.retryBetween)])
        #expect(fold.label(now: Sample.now) == "You stopped after 1m 36s")
    }

    @Test func theRunningTurnTicksAndFoldsUnderTheSameRowWhenItEnds() throws {
        let running = TranscriptLayout.rows(entries: S.retryEntries(), live: .idle, session: S.retrySession())
        let line = try #require(running.first { if case .fold = $0.content { true } else { false } })
        #expect(line.content == .fold(.init(kind: .working(since: S.retryStart))))
        #expect(TranscriptRow.Fold(kind: .working(since: S.retryStart)).label(now: S.retryStart + 12) == "Working for 12s")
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
        let gap = ChatScreen<Never, Never, Never>.gap
        let rows = TranscriptLayout.rows(
            entries: S.darkEntries() + S.darkFollowUp, live: .idle, session: S.darkSession(), expanded: ["fold-1"])
        let prompt = rows[0], fold = rows[1], work = rows[2], answer = rows[rows.count - 3], next = rows[rows.count - 2]
        #expect(gap(fold, prompt) == DSSpacing.md)
        #expect(gap(work, fold) == DSSpacing.sm)
        #expect(gap(next, answer) == DSSpacing.xxl)
        #expect(gap(answer, rows[rows.count - 4]) == DSSpacing.lg)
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
        let stored = "The user stored the network secret STRIPE_KEY for api.stripe.com, files.stripe.com. Commands you "
            + "start from now on have STRIPE_KEY set to a placeholder; use it exactly like the real key."
        let entries = [
            Sample.user("Charge the test card.", id: "1", at: Sample.ago(minutes: 3)),
            Sample.tool("request_network_secret", arguments: [:], outcome: .succeeded(output: nil), id: "2",
                at: Sample.ago(minutes: 2.9)),
            Sample.assistant("I've asked you for STRIPE_KEY.", id: "3", at: Sample.ago(minutes: 2.8)),
            Sample.user(stored, id: "4", at: Sample.ago(minutes: 1)),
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
        let answer = Sample.user(
            "The user declined to provide the network secret STRIPE_KEY. Don't ask for it again unless they bring it up.",
            id: "4", at: Sample.ago(minutes: 1))
        let turn = [
            Sample.user("Charge the test card.", id: "1", at: Sample.ago(minutes: 3)),
            Sample.assistant("I've asked you for STRIPE_KEY.", id: "3", at: Sample.ago(minutes: 2.8)),
            answer,
        ]
        #expect(TranscriptTiming.clockStart(of: turn) == answer.createdAt.addingTimeInterval(-12))
    }

    @Test func readsADeclinedSecretAndNothingElse() {
        let declined = "The user declined to provide the network secret STRIPE_KEY. Don't ask for it again unless they "
            + "bring it up."
        #expect(SecretRequestOutcomes.pair(for: declined) == .init(question: "STRIPE_KEY", answer: "Declined"))
        #expect(SecretRequestOutcomes.pair(for: "The user stored the network secret STRIPE_KEY for me.") == nil)
    }

    @Test func endsAFailedRunWithItsFailure() {
        let rows = rows(S.darkSession(run: Sample.failure(.auth, message: "", run: "run-dark")), S.darkEntries(reply: false))
        #expect(rows.last == .failure(.key))
        #expect(rows.contains(worked(372)))
    }

    @Test func timesAFinishedTurnByItsMessagesAndTools() {
        // After an edit the server writes a notice into the turn with a time older than the turn's first message.
        let notice = Entry(
            id: "17", createdAt: S.darkStart.addingTimeInterval(-3),
            body: .native(.init(nativeKind: "cloud-swe.notice", payload: .object([:]))))
        let rows = rows(S.darkSession(), S.darkEntries() + [notice])
        #expect(rows.contains(worked(372)))
    }

    @Test func marksWhereEarlierMessagesWereSummarised() {
        let rows = rows(S.darkSession(), S.darkEntries() + [S.compactionMarker] + S.darkFollowUp)
        let summarised = rows.firstIndex(of: .summarised)
        #expect(summarised == 3)
        #expect(rows.last == .reply("Added two tests in theme.test.ts. All 14 pass."))
    }

    @Test func showsAnUnknownCommandOutcomeAndChecksTheSandbox() {
        let session = S.retrySession(
            run: .uncertain(.init(runId: "run-retry", operationId: "op-1", reason: "restarted")))
        let rows = rows(
            session, S.retryEntries(last: .uncertain(.init(operationId: "op-2", reason: "restarted", output: nil))))
        #expect(rows.suffix(2) == [.uncertain(command: "pnpm --filter server test proxy"), .status(.checking)])
    }

    @Test func saysTheSandboxIsStarting() {
        let rows = rows(S.retrySession(workspace: .starting), [Sample.user(id: "1", at: S.retryStart)])
        #expect(rows.last == .status(.starting))
    }

    @Test func putsCompactionAboveTheWorkingLine() {
        let compaction = CompactionState(reason: Open(.threshold), blocking: true, attempt: 1, nextAttemptAt: nil)
        #expect(rows(S.retrySession(compaction: compaction), S.retryEntries()).last == .status(.compacting))
    }

    @Test func countsDownToTheNextAttempt() {
        let next = Sample.now.addingTimeInterval(24)
        let run = RunState.retrying(.init(runId: "run-retry", code: Open(.rateLimited), message: "", nextAttemptAt: next))
        #expect(rows(S.retrySession(run: run), S.retryEntries()).last == .status(.retrying(Open(.rateLimited), at: next)))
    }

    @Test func showsTheStreamingAnswerAndLiveToolsAfterTheHistory() {
        let live = Sample.live(
            "Running the proxy tests now.",
            tools: [Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_live")])
        let rows = TranscriptLayout.rows(
            entries: [Sample.user(id: "1", at: S.retryStart)], live: live, session: S.retrySession())
        // The running call shimmers at the bottom, so no "Thinking" line follows it.
        #expect(rows.map { $0.id } == ["u-1", "fold-1", "live-message", "x-toolu_live"])
        guard case .tool(let call) = rows[rows.count - 1].content else {
            Issue.record("no live tool row")
            return
        }
        #expect(call.isLive && call.summary.activeText == "Running pnpm --filter server test proxy")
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

    @Test func tryAgainSendsThePersonsNewestMessageWithItsImages() {
        let images: [AttachmentID] = ["img-1", "img-2"]
        let entries = [
            Sample.user("First ask.", id: "1"),
            Sample.assistant("Done.", id: "2"),
            Sample.user("Now add a test.", id: "3", images: images),
            Sample.assistant("Working on it.", id: "4"),
        ]
        #expect(TranscriptLayout.retryMessage(in: entries) == RetryMessage(text: "Now add a test.", images: images))
    }

    @Test func tryAgainNeverResendsAnInstructionAQuestionsAnswerCameAfter() {
        // The answer started the failed run, so the older instruction is finished work: the caller sends "Try again.".
        #expect(TranscriptLayout.retryMessage(in: S.flakyEntries) == nil)
    }

    @Test func tryAgainNeverResendsAnInstructionASecretOutcomeCameAfter() {
        let stored = "The user stored the network secret STRIPE_KEY for api.stripe.com, files.stripe.com. Commands you "
            + "start from now on have STRIPE_KEY set to a placeholder; use it exactly like the real key."
        let declined = "The user declined to provide the network secret STRIPE_KEY. Don't ask for it again unless they "
            + "bring it up."
        for outcome in [stored, declined] {
            let entries = [
                Sample.user("Charge the test card.", id: "1"),
                Sample.assistant("I need a Stripe key.", id: "2"),
                Sample.user(outcome, id: "3"),
                Sample.assistant("Working on it.", id: "4"),
            ]
            #expect(TranscriptLayout.retryMessage(in: entries) == nil)
        }
    }

    @Test func tryAgainSendsThePersonsMessageWrittenAfterAnAnswer() {
        let entries = S.flakyEntries + [Sample.user("Use fake timers.", id: "11")]
        #expect(TranscriptLayout.retryMessage(in: entries) == RetryMessage(text: "Use fake timers.", images: []))
    }

    @Test func secretOutcomesMatchOnlyTheServersText() {
        #expect(SecretRequestOutcomes.isOutcome(
            "The user stored the network secret A for x.com. Commands you start from now on have A set to a "
                + "placeholder; use it exactly like the real key."))
        #expect(!SecretRequestOutcomes.isOutcome("The user stored the network secret in the wrong place, fix it."))
        #expect(!SecretRequestOutcomes.isOutcome("Add a retry."))
    }

    @Test func tryAgainHasNothingToSendWithoutAMessage() {
        #expect(TranscriptLayout.retryMessage(in: [Sample.assistant("Hello.", id: "1")]) == nil)
    }
}

private extension Entry {
    var userText: String {
        guard case .message(let message) = body else { return "" }
        return message.content.compactMap { if case .text(let text) = $0 { text } else { nil } }.joined()
    }
}

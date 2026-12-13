import Foundation
import Testing

@testable import CloudSWE

/// The transcript's rows for the sample chats, built from the same samples the gallery draws.
struct TranscriptLayoutTests {
    typealias S = TranscriptSamples

    private func rows(_ session: Session, _ entries: [Entry], live: LiveState = .idle) -> [TranscriptRow.Content] {
        TranscriptLayout.rows(entries: entries, live: live, session: session).map(\.content)
    }

    @Test func showsEveryStepOfTheRunningTurn() throws {
        let rows = rows(S.retrySession(), S.retryEntries())
        try #require(rows.count == 8)
        #expect(rows[0] == .user(text: Sample.user().userText, images: []))
        #expect(rows[1] == .thought(.init(text: S.retryThought, isLive: false)))
        #expect(rows[2] == .reply("I'll find where the proxy forwards pushes, then wrap the upstream call in a bounded retry."))
        guard case .tool(let read) = rows[3] else { Issue.record("no read row"); return }
        #expect(read.verb == "Read" && read.target == "git/proxy.ts")
        #expect(rows[4] == .commands(count: 3))
        guard case .tool(let edit) = rows[5] else { Issue.record("no edit row"); return }
        #expect(edit.verb == "Edited" && edit.added == 38 && edit.removed == 6)
        guard case .running(let command) = rows[6] else { Issue.record("no running row"); return }
        #expect(command.target == "pnpm --filter server test proxy")
        #expect(rows[7] == .status(.working(since: S.retryStart)))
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
            let entry = WorkLogSamples.tool(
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
    @Test func onlyAWebSearchQueryIsNotCode() throws {
        func summary(_ name: String, _ arguments: [String: JSONValue]) throws -> ToolSummary {
            let entry = WorkLogSamples.tool("1", at: Sample.now, name, arguments, outcome: .succeeded(output: nil))
            guard case .tool(let tool) = entry.body else { throw CancellationError() }
            return try #require(ToolSummary(tool))
        }
        #expect(try !summary("web_search", ["query": .string("swiftui custom font weight")]).isTargetCode)
        #expect(try summary("read", ["path": .string("git/proxy.ts")]).isTargetCode)
        #expect(try summary("grep", ["pattern": .string("retry\\(")]).isTargetCode)
        #expect(try summary("web_fetch", ["urls": .array([.string("https://a.example")])]).isTargetCode)
    }

    @Test func collapsesAFinishedTurnToItsReply() {
        #expect(
            rows(S.darkSession(), S.darkEntries()) == [
                .user(
                    text: "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
                    images: []),
                .worked(seconds: 372, steps: 14),
                .reply(S.darkReply),
            ])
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
        try #require(rows.count == 4)
        guard case .user = rows[0], case .worked = rows[1] else { Issue.record("no question or line: \(rows)"); return }
        #expect(
            rows[2] == .answers([
                .init(question: "How should the test fake time?", answer: "node:test mock timers"),
                .init(question: "Keep the old real-timer test?", answer: "No, replace it"),
            ]))
        #expect(rows[3] == .reply("The keep-alive test uses mock timers now."))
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
        try #require(rows.count == 4)
        #expect(rows[0] == .user(text: "Charge the test card.", images: []))
        // 12 s before the agent stopped to wait, and 60 s after the secret came: the wait isn't work.
        guard case .worked(let seconds, _) = rows[1] else { Issue.record("no work line: \(rows)"); return }
        #expect(seconds == 72)
        #expect(rows[2] == .answers([.init(question: "STRIPE_KEY", answer: "Saved for api.stripe.com, files.stripe.com")]))
        #expect(rows[3] == .reply("Charged the test card."))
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
        #expect(WorkLogLayout.clockStart(of: turn) == answer.createdAt.addingTimeInterval(-12))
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
        #expect(rows.contains(.worked(seconds: 372, steps: 14)))
    }

    @Test func timesAFinishedTurnByItsMessagesAndTools() {
        // After an edit the server writes a notice into the turn with a time older than the turn's first message.
        let notice = Entry(
            id: "17", createdAt: S.darkStart.addingTimeInterval(-3),
            body: .native(.init(nativeKind: "cloud-swe.notice", payload: .object([:]))))
        let rows = rows(S.darkSession(), S.darkEntries() + [notice])
        #expect(rows.contains(.worked(seconds: 372, steps: 14)))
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
        #expect(rows.map { $0.id }.suffix(3) == ["live-message", "live-toolu_live", "status"])
        guard case .running(let summary) = rows[rows.count - 2].content else {
            Issue.record("no live tool row")
            return
        }
        #expect(summary.activeText == "Running pnpm --filter server test proxy")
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

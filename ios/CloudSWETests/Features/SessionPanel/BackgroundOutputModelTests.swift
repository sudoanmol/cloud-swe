import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct BackgroundOutputModelTests {
    @Test func theFirstReadReplacesAndAPullAppendsFromTheLastByte() async throws {
        let (state, session, command) = running()
        let service = SampleService(state)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)

        await model.load()
        #expect(model.text == "abc")
        #expect(model.command?.id == command.id)
        #expect(model.isLive)
        #expect(!model.hasSkippedOutput)

        var next = state
        next.outputs[command.id] = Sample.backgroundOutput("abcdef", command: command)
        service.update { $0 = next }
        await model.refresh()

        #expect(model.text == "abcdef")
        let calls = service.calls(to: .backgroundOutput)
        #expect(calls.count == 2)
        guard case .backgroundOutput(_, _, let query) = try #require(calls.last) else {
            Issue.record("Expected an output call")
            return
        }
        #expect(query.offset == 3)
    }

    @Test func aCutShortAnswerSaysSo() async {
        let (state, session, command) = running()
        var cut = state
        cut.outputs[command.id] = BackgroundOutput(
            command: command, live: true, offset: 5, outputBytes: 11, skippedBytes: 5, text: "def")
        let model = BackgroundOutputModel(
            session: session.id, commandID: command.id, service: SampleService(cut))

        await model.load()
        #expect(model.text == "def")
        #expect(model.hasSkippedOutput)
    }

    @Test func midStreamOffsetJumpsDuplicateOffsetsAndMultibyteUTF8() async throws {
        let (state, session, command) = running()
        let service = SampleService(state)
        // Start with a multi-byte UTF-8 string ("é" is 2 UTF-8 bytes, "🚀" is 4 UTF-8 bytes -> 6 bytes total).
        service.update {
            $0.outputs[command.id] = BackgroundOutput(
                command: command, live: true, offset: 0, outputBytes: 6, skippedBytes: 0, text: "é🚀")
        }
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()
        #expect(model.text == "é🚀")
        #expect(!model.hasSkippedOutput)

        // A stale/duplicate chunk with an offset behind nextOffset (6) must not be appended twice.
        service.update {
            $0.outputs[command.id] = BackgroundOutput(
                command: command, live: true, offset: 2, outputBytes: 6, skippedBytes: 0, text: "🚀")
        }
        await model.refresh()
        #expect(model.text == "é🚀")
        #expect(!model.hasSkippedOutput)
        guard case .backgroundOutput(_, _, let firstRefreshQuery) = try #require(service.calls(to: .backgroundOutput).last)
        else {
            Issue.record("Expected an output call")
            return
        }
        #expect(firstRefreshQuery.offset == 6, "offset advances by UTF-8 byte count, not Character count")

        // A forward jump past nextOffset marks skipped output and appends the new tail.
        service.update {
            $0.outputs[command.id] = BackgroundOutput(
                command: command, live: true, offset: 20, outputBytes: 24, skippedBytes: 0, text: "tail")
        }
        await model.refresh()
        #expect(model.hasSkippedOutput)
        #expect(model.text == "é🚀tail")
    }

    @Test func aFailedFirstReadCanBeTriedAgain() async {
        let (state, session, command) = running()
        let service = SampleService(state)
        service.onNext(.backgroundOutput, .fail(.refusal(.backgroundCommandNotFound)))
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)

        await model.load()
        #expect(model.failure?.code == .backgroundCommandNotFound)
        #expect(model.text.isEmpty)

        service.restore(.backgroundOutput)
        let gate = service.holdNext(.backgroundOutput)
        let retrying = Task { await model.retry() }
        await gate.arrived()
        if case .loading = model.state {
        } else {
            Issue.record("Expected retry from failed state to enter .loading immediately")
        }
        gate.release()
        await retrying.value
        #expect(model.failure == nil)
        #expect(model.text == "abc")
    }

    @Test func aFailedRefreshKeepsTheOutputItHas() async {
        let (state, session, command) = running()
        let service = SampleService(state)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()

        service.onNext(.backgroundOutput, .fail(.noAnswer))
        await model.refresh()
        #expect(model.text == "abc")
        #expect(model.failure == .noAnswer)
    }

    // MARK: Following

    /// What the model waits on between reads: records each wait and lets the test change the world during it.
    private final class Waits {
        var durations: [Duration] = []
        var during: (Int) -> Void = { _ in }

        func wait(_ duration: Duration) {
            durations.append(duration)
            during(durations.count)
        }
    }

    private func following(
        _ state: SampleState, _ session: Session, _ command: BackgroundCommand
    ) -> (BackgroundOutputModel, SampleService, Waits) {
        let service = SampleService(state)
        let waits = Waits()
        let model = BackgroundOutputModel(
            session: session.id, commandID: command.id, service: service, sleep: { waits.wait($0) })
        return (model, service, waits)
    }

    private func ending(_ command: BackgroundCommand) -> BackgroundCommand {
        BackgroundCommand(
            id: command.id, command: command.command, cwd: command.cwd, conversationId: command.conversationId,
            startedAt: command.startedAt, checkedAt: Sample.now, state: Sample.exited())
    }

    @Test func aRunningCommandIsReadAgainEveryTwoSecondsUntilItEnds() async throws {
        let (state, session, command) = running()
        let (model, service, waits) = following(state, session, command)
        waits.during = { count in
            service.update { state in
                if count == 1 {
                    state.outputs[command.id] = Sample.backgroundOutput("abcdef", command: command)
                } else {
                    let done = self.ending(command)
                    state.store(Sample.session(id: session.id, title: session.title, workspace: .running, backgroundCommands: [done]))
                    state.outputs[command.id] = Sample.backgroundOutput("abcdefgh", command: done)
                }
            }
        }

        await model.load()
        await model.follow()

        #expect(model.text == "abcdefgh")
        #expect(!model.isRunning)
        #expect(!model.isLive)
        #expect(waits.durations == [.seconds(2), .seconds(2)])
        // The first read, and one for each wait; none after the command ended.
        #expect(service.calls(to: .backgroundOutput).count == 3)
    }

    @Test func aSleepingSandboxIsReadLessOften() async {
        let (state, session, command) = running()
        var asleep = state
        asleep.outputs[command.id] = BackgroundOutput(
            command: command, live: false, offset: 0, outputBytes: 3, skippedBytes: 0, text: "abc")
        let (model, service, waits) = following(asleep, session, command)
        waits.during = { count in
            if count == 2 {
                service.update { $0.store(Sample.session(id: session.id, title: session.title, backgroundCommands: [self.ending(command)])) }
            }
        }

        await model.load()
        #expect(!model.isLive)
        await model.follow()

        #expect(waits.durations.first == .seconds(10))
    }

    @Test func followingNeverStartsForACommandThatEnded() async {
        let (state, session, command) = ended()
        let (model, service, waits) = following(state, session, command)

        await model.load()
        await model.follow()

        #expect(waits.durations.isEmpty)
        #expect(service.calls(to: .backgroundOutput).count == 1)
    }

    @Test func followingStartsOnlyAfterALoadOrRetrySucceeds() async {
        let (state, session, command) = running()
        let (model, service, waits) = following(state, session, command)
        waits.during = { _ in
            service.update { $0.store(Sample.session(id: session.id, title: session.title, backgroundCommands: [self.ending(command)])) }
        }
        service.onNext(.backgroundOutput, .fail(.noAnswer))

        await model.load()
        await model.follow()
        #expect(!model.isRunning)
        #expect(waits.durations.isEmpty)

        await model.retry()
        #expect(model.isRunning)
        // What the screen does when `isRunning` turns true: follow again.
        await model.follow()

        #expect(waits.durations == [.seconds(2)])
        #expect(!model.isRunning)
    }

    @Test func everyReadHandsTheCommandToTheListUnderTheScreen() async throws {
        let (state, session, command) = running()
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: SampleService(state))
        var seen: [BackgroundCommand] = []
        let token = BackgroundCommandReads.listen(in: session.id) { seen.append($0) }
        await model.load()
        BackgroundCommandReads.stop(token, in: session.id)
        await model.refresh()

        // Only while the list listened.
        #expect(seen.map(\.id) == [command.id])
    }

    // MARK: Held output

    @Test func aReadChangesOnlyTheLastChunkAndAddsNewOnes() async throws {
        let (state, session, command) = running()
        let lines = (0..<120).map { "line \($0)" }
        var long = state
        long.outputs[command.id] = Sample.backgroundOutput(lines.joined(separator: "\n") + "\n", command: command)
        let service = SampleService(long)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()
        let before = model.chunks
        #expect(before.map(\.lines.count) == [50, 50, 21])

        let more = (lines + ["line 120", "line 121"]).joined(separator: "\n") + "\n"
        service.update { $0.outputs[command.id] = Sample.backgroundOutput(more, command: command) }
        await model.refresh()

        #expect(Array(model.chunks.prefix(2)) == Array(before.prefix(2)))
        #expect(model.chunks.map(\.id) == before.map(\.id))
        #expect(model.chunks.last?.lines.suffix(3) == ["line 120", "line 121", ""])
        #expect(model.text == more)
    }

    @Test func aLongLogKeepsItsNewestOutputAndSaysTheRestIsntShown() async throws {
        let (state, session, command) = running()
        let line = String(repeating: "x", count: 99)
        let first = (0..<3_000).map { "\($0) \(line)" }.joined(separator: "\n") + "\n"
        var long = state
        long.outputs[command.id] = Sample.backgroundOutput(first, command: command)
        let service = SampleService(long)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)

        await model.load()
        #expect(first.utf8.count > BackgroundOutputModel.keptBytes)
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count <= BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("2999 \(line)\n"))

        service.update { $0.outputs[command.id] = Sample.backgroundOutput(first + "the newest\n", command: command) }
        await model.refresh()
        #expect(model.text.utf8.count <= BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("2999 \(line)\nthe newest\n"))
    }

    @Test func aLineLongerThanTheLogKeepsItsEnd() async throws {
        let (state, session, command) = running()
        let huge = String(repeating: "a", count: BackgroundOutputModel.keptBytes) + "the end"
        var long = state
        long.outputs[command.id] = Sample.backgroundOutput(huge, command: command)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: SampleService(long))

        await model.load()
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("the end"))
    }

    @Test func aLineAsLongAsTheLogStaysWhenItsNewlineArrives() async throws {
        let (state, session, command) = running()
        let line = String(repeating: "a", count: BackgroundOutputModel.keptBytes)
        var long = state
        long.outputs[command.id] = Sample.backgroundOutput(line, command: command)
        let service = SampleService(long)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()
        #expect(model.text == line)

        service.update { $0.outputs[command.id] = Sample.backgroundOutput(line + "\n", command: command) }
        await model.refresh()
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes, "only the one byte over the limit went")
        #expect(model.text.hasSuffix("aaa\n"))
    }

    @Test func aCutLandsBetweenCharactersAndTheCountStaysRight() async throws {
        let (state, session, command) = running()
        // One byte over the limit, in two-byte letters: the cut would land in the middle of the first one.
        let first = String(repeating: "é", count: BackgroundOutputModel.keptBytes / 2) + "x"
        var long = state
        long.outputs[command.id] = Sample.backgroundOutput(first, command: command)
        let service = SampleService(long)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()
        #expect(!model.text.unicodeScalars.contains("\u{FFFD}"))
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes - 1, "the whole letter went, not half of it")
        #expect(model.text.hasSuffix("éx"))

        service.update { $0.outputs[command.id] = Sample.backgroundOutput(first + "yy", command: command) }
        await model.refresh()
        #expect(!model.text.unicodeScalars.contains("\u{FFFD}"))
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes - 1)
        #expect(model.text.hasSuffix("éxyy"))
    }

    @Test func followingStopsWhenTheServerNoLongerKnowsTheCommand() async {
        let (state, session, command) = running()
        let (model, service, waits) = following(state, session, command)
        waits.during = { _ in service.onNext(.backgroundOutput, .fail(.refusal(.backgroundCommandNotFound))) }

        await model.load()
        await model.follow()

        #expect(waits.durations.count == 1)
        #expect(model.failure?.code == .backgroundCommandNotFound)
        #expect(model.text == "abc")
    }

    @Test func aFailedReadWhileFollowingKeepsTheTextAndTriesAgain() async {
        let (state, session, command) = running()
        let (model, service, waits) = following(state, session, command)
        waits.during = { count in
            if count == 1 { service.onNext(.backgroundOutput, .fail(.noAnswer)) }
            if count == 2 { service.update { $0.store(Sample.session(id: session.id, title: session.title, backgroundCommands: [self.ending(command)])) } }
        }

        await model.load()
        await model.follow()

        #expect(waits.durations.count == 2)
        #expect(model.text == "abc")
        // The read after the failure got an answer, so the failure is gone.
        #expect(model.failure == nil)
    }

    @Test func closingTheScreenStopsFollowing() async {
        let (state, session, command) = running()
        let service = SampleService(state)
        let gate = SampleGate()
        let model = BackgroundOutputModel(
            session: session.id, commandID: command.id, service: service, sleep: { _ in try await gate.pass() })
        await model.load()
        let run = Task { await model.follow() }
        await gate.arrived()
        run.cancel()
        gate.release()
        await run.value
        // Only the first read: cancelling during the wait read nothing more.
        #expect(service.calls(to: .backgroundOutput).count == 1)
    }

    private func running() -> (SampleState, Session, BackgroundCommand) {
        let command = Sample.backgroundCommand(
            "pnpm dev", state: .running(stopping: false), startedAt: Sample.ago(minutes: 12))
        let session = Sample.session(
            title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])
        var state = SampleState()
        state.add(session)
        state.outputs[command.id] = Sample.backgroundOutput("abc", command: command)
        return (state, session, command)
    }

    private func ended() -> (SampleState, Session, BackgroundCommand) {
        let command = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        let session = Sample.session(
            title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])
        var state = SampleState()
        state.add(session)
        state.outputs[command.id] = Sample.backgroundOutput("abc", command: command)
        return (state, session, command)
    }
}

import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct BackgroundOutputModelTests {
    private let rig = CommandRig()
    private var model: BackgroundOutputModel { rig.output }

    /// The output reads the server got, oldest first.
    private var reads: [SampleCall] { rig.service.calls(to: .backgroundOutput) }

    private func read(from offset: Int) -> SampleCall {
        .backgroundOutput(rig.command.id, rig.session.id, from: offset)
    }

    @Test func theFirstReadReplacesAndAPullAppendsFromTheLastByte() async {
        await model.read()
        #expect(model.text == "abc")
        #expect(model.command?.id == rig.command.id)
        #expect(model.isLive)
        #expect(!model.hasSkippedOutput)

        rig.write("abcdef")
        await model.read()

        #expect(model.text == "abcdef")
        #expect(reads == [read(from: 0), read(from: 3)])
    }

    @Test func aCutShortAnswerSaysSo() async {
        rig.write("def", from: 5)

        await model.read()
        #expect(model.text == "def")
        #expect(model.hasSkippedOutput)
    }

    @Test func midStreamOffsetJumpsDuplicateOffsetsAndMultibyteUTF8() async {
        // "é" is 2 bytes in UTF-8 and "🚀" is 4.
        rig.write("é🚀")
        await model.read()
        #expect(model.text == "é🚀")
        #expect(!model.hasSkippedOutput)

        // A chunk from before the next byte (6) is a repeat.
        rig.write("🚀", from: 2)
        await model.read()
        #expect(model.text == "é🚀")
        #expect(!model.hasSkippedOutput)
        #expect(reads.last == read(from: 6), "the offset counts UTF-8 bytes, not characters")

        // One from after it leaves a gap.
        rig.write("tail", from: 20)
        await model.read()
        #expect(model.hasSkippedOutput)
        #expect(model.text == "é🚀tail")
    }

    @Test func aFailedFirstReadCanBeTriedAgain() async {
        rig.service.onNext(.backgroundOutput, .fail(.refusal(.backgroundCommandNotFound)))

        await model.read()
        #expect(model.failure?.code == .backgroundCommandNotFound)
        #expect(model.text.isEmpty)

        await model.read()
        #expect(model.failure == nil)
        #expect(model.text == "abc")
    }

    @Test func aFailedRefreshKeepsTheOutputItHas() async {
        await model.read()

        rig.service.onNext(.backgroundOutput, .fail(.noAnswer))
        await model.read()
        #expect(model.text == "abc")
        #expect(model.failure == .noAnswer)
    }

    @Test func everyReadHandsTheCommandToTheListUnderTheScreen() async {
        await model.read()
        #expect(rig.looks.commands(of: rig.session) == [rig.command])

        let ended = rig.end()
        await model.read()
        #expect(rig.looks.commands(of: rig.session) == [ended])
    }

    // MARK: Following

    @Test func aRunningCommandIsReadAgainEveryTwoSecondsUntilItEnds() async {
        rig.duringWait = { rig, count in
            rig.write(count == 1 ? "abcdef" : "abcdefgh")
            if count == 2 { rig.end() }
        }

        await model.read()
        await model.follow()

        #expect(model.text == "abcdefgh")
        #expect(!model.isRunning)
        #expect(!model.isLive)
        #expect(rig.waits == [.seconds(2), .seconds(2)])
        // The first read, and one for each wait; none after the command ended.
        #expect(reads.count == 3)
    }

    @Test func aSleepingSandboxIsReadLessOften() async {
        rig.write("abc", from: 0, live: false)
        rig.duringWait = { rig, count in
            if count == 2 { rig.end() }
        }

        await model.read()
        #expect(!model.isLive)
        await model.follow()

        #expect(rig.waits.first == .seconds(10))
    }

    @Test func followingNeverStartsForACommandThatEnded() async {
        let rig = CommandRig(Sample.exited())

        await rig.output.read()
        await rig.output.follow()

        #expect(rig.waits.isEmpty)
        #expect(rig.service.calls(to: .backgroundOutput).count == 1)
    }

    @Test func followingStartsOnlyAfterALoadOrRetrySucceeds() async {
        rig.duringWait = { rig, _ in rig.end() }
        rig.service.onNext(.backgroundOutput, .fail(.noAnswer))

        await model.read()
        await model.follow()
        #expect(!model.isRunning)
        #expect(rig.waits.isEmpty)

        await model.read()
        #expect(model.isRunning)
        // What the screen does when `isRunning` turns true: follow again.
        await model.follow()

        #expect(rig.waits == [.seconds(2)])
        #expect(!model.isRunning)
    }

    @Test func followingStopsWhenTheServerNoLongerKnowsTheCommand() async {
        rig.duringWait = { rig, _ in
            rig.service.onNext(.backgroundOutput, .fail(.refusal(.backgroundCommandNotFound)))
        }

        await model.read()
        await model.follow()

        #expect(rig.waits.count == 1)
        #expect(model.failure?.code == .backgroundCommandNotFound)
        #expect(model.text == "abc")
    }

    @Test func aFailedReadWhileFollowingKeepsTheTextAndTriesAgain() async {
        rig.duringWait = { rig, count in
            if count == 1 { rig.service.onNext(.backgroundOutput, .fail(.noAnswer)) }
            if count == 2 { rig.end() }
        }

        await model.read()
        await model.follow()

        #expect(rig.waits.count == 2)
        #expect(model.text == "abc")
        // The read after the failure got an answer, so the failure is gone.
        #expect(model.failure == nil)
    }

    @Test func closingTheScreenStopsFollowing() async {
        let gate = SampleGate()
        let model = BackgroundOutputModel(
            session: rig.session.id, commandID: rig.command.id, service: rig.service,
            sleep: { _ in try await gate.pass() })
        await model.read()
        let run = Task { await model.follow() }
        await gate.arrived()
        run.cancel()
        gate.release()
        await run.value
        // Only the first read: cancelling during the wait read nothing more.
        #expect(reads.count == 1)
    }

    // MARK: Held output

    @Test func aReadChangesOnlyTheLastChunkAndAddsNewOnes() async {
        let lines = (0..<120).map { "line \($0)" }
        rig.write(lines.joined(separator: "\n") + "\n")
        await model.read()
        let before = model.chunks
        #expect(before.map(\.lines.count) == [50, 50, 21])

        let more = (lines + ["line 120", "line 121"]).joined(separator: "\n") + "\n"
        rig.write(more)
        await model.read()

        #expect(Array(model.chunks.prefix(2)) == Array(before.prefix(2)))
        #expect(model.chunks.map(\.id) == before.map(\.id))
        #expect(model.chunks.last?.lines.suffix(3) == ["line 120", "line 121", ""])
        #expect(model.text == more)
    }

    @Test func aLongLogKeepsItsNewestOutputAndSaysTheRestIsntShown() async {
        let line = String(repeating: "x", count: 99)
        let first = (0..<3_000).map { "\($0) \(line)" }.joined(separator: "\n") + "\n"
        rig.write(first)

        await model.read()
        #expect(first.utf8.count > BackgroundOutputModel.keptBytes)
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count <= BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("2999 \(line)\n"))

        rig.write(first + "the newest\n")
        await model.read()
        #expect(model.text.utf8.count <= BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("2999 \(line)\nthe newest\n"))
    }

    @Test func aLineLongerThanTheLogKeepsItsEnd() async {
        rig.write(String(repeating: "a", count: BackgroundOutputModel.keptBytes) + "the end")

        await model.read()
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes)
        #expect(model.text.hasSuffix("the end"))
    }

    @Test func aLineAsLongAsTheLogStaysWhenItsNewlineArrives() async {
        let line = String(repeating: "a", count: BackgroundOutputModel.keptBytes)
        rig.write(line)
        await model.read()
        #expect(model.text == line)

        rig.write(line + "\n")
        await model.read()
        #expect(model.isTrimmed)
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes, "only the one byte over the limit went")
        #expect(model.text.hasSuffix("aaa\n"))
    }

    @Test func aCutLandsBetweenCharactersAndTheCountStaysRight() async {
        // One byte over the limit, in two-byte letters: the cut would land in the middle of the first one.
        let first = String(repeating: "é", count: BackgroundOutputModel.keptBytes / 2) + "x"
        rig.write(first)
        await model.read()
        #expect(!model.text.unicodeScalars.contains("\u{FFFD}"))
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes - 1, "the whole letter went, not half of it")
        #expect(model.text.hasSuffix("éx"))

        rig.write(first + "yy")
        await model.read()
        #expect(!model.text.unicodeScalars.contains("\u{FFFD}"))
        #expect(model.text.utf8.count == BackgroundOutputModel.keptBytes - 1)
        #expect(model.text.hasSuffix("éxyy"))
    }
}

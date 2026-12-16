import Foundation
import Testing

@testable import CloudSWE

/// How long the transcript's rows take in the longest chat the app holds (`SampleStress`): 2,000 entries. A change
/// must cost what changed. Each check compares against a build from nothing on the same machine, in the same run,
/// so a slow machine can't fail it and a change that rebuilds the whole chat can't pass it. Each side is its fastest
/// run: other work on the machine only ever adds time, and a median let a burst of it during one side fail the
/// smallest gain (the full suite on a Mac at a load of 90, 2026-12-15).
@Suite(.serialized) struct TranscriptSpeedTests {
    private static let finished = SampleStress.entries(turns: 200, steps: 2)
    private static let running = Sample.session(run: .running("run-2"))

    /// The live layer after `step` streamed deltas of an answer.
    private static func live(_ step: Int) -> LiveState {
        Sample.live(String(repeating: "The proxy retries a refused push. ", count: step + 1), tools: [])
    }

    /// The fastest of `runs` timings of `work`, in milliseconds.
    private static func milliseconds(runs: Int = 15, _ work: (Int) -> Void) -> Double {
        let clock = ContinuousClock()
        let times = (0..<runs).map { run in
            let duration = clock.measure { work(run) }
            return Double(duration.components.seconds) * 1_000 + Double(duration.components.attoseconds) / 1e15
        }
        return times.min() ?? 0
    }

    private static func fromNothing(_ entries: [Entry], live: LiveState) -> Double {
        milliseconds(runs: 7) { _ in
            _ = TranscriptLayout.rows(entries: entries, live: live, session: running)
        }
    }

    @Test func aStreamedWordInALongChatIsFarCheaperThanABuild() {
        let entries = Self.finished + SampleStress.turn(200, steps: 2, firstID: 2_001, answered: false)
        let rows = TranscriptRows()
        _ = rows.rows(entries: entries, live: .idle, session: Self.running)
        let delta = Self.milliseconds { step in
            _ = rows.rows(entries: entries, live: Self.live(step), session: Self.running)
        }
        let build = Self.fromNothing(entries, live: Self.live(0))
        print("SPEED 200 turns: build \(build) ms, streamed word \(delta) ms, \(build / delta)x")
        #expect(delta * 20 < build)
    }

    @Test func aStreamedWordInOneLongTurnIsFarCheaperThanABuild() {
        // One turn of 2,000 entries with no words between its 1,500 calls: all of it is one group, whose line
        // counts every call, so each streamed word still walks the turn. The gain here is the smallest.
        let entries = SampleStress.turn(0, steps: 500, firstID: 1, answered: false)
        let rows = TranscriptRows()
        _ = rows.rows(entries: entries, live: .idle, session: Self.running)
        let delta = Self.milliseconds { step in
            _ = rows.rows(entries: entries, live: Self.live(step), session: Self.running)
        }
        let build = Self.fromNothing(entries, live: Self.live(0))
        print("SPEED one long turn: build \(build) ms, streamed word \(delta) ms, \(build / delta)x")
        #expect(delta * 3 < build)
    }

    @Test func aNewEntryInALongChatIsFarCheaperThanABuild() {
        var entries = Self.finished + SampleStress.turn(200, steps: 2, firstID: 2_001, answered: false)
        let rows = TranscriptRows()
        _ = rows.rows(entries: entries, live: .idle, session: Self.running)
        let commit = Self.milliseconds { step in
            let id = EntryID(String(3_000 + step))
            entries.append(Sample.tool(id: id, at: SampleStress.start.addingTimeInterval(Double(3_000 + step))))
            _ = rows.rows(entries: entries, live: .idle, session: Self.running)
        }
        let build = Self.fromNothing(entries, live: .idle)
        print("SPEED 200 turns: build \(build) ms, new entry \(commit) ms, \(build / commit)x")
        #expect(commit * 2 < build)
    }
}

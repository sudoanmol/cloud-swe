#if DEBUG
import Foundation

/// The longest chat the app holds, for speed checks: `-sample stress` opens the app on it, and the speed tests time
/// the transcript on the same entries. A finished turn is a prompt, `steps` rounds of a thought and three calls
/// (a read, a command and an edit with its patch), and an answer in markdown.
nonisolated enum SampleStress {
    static let start = Sample.ago(hours: 6)

    /// `turns` finished turns, oldest first, with IDs counting up from `firstID`.
    static func entries(turns: Int, steps: Int, firstID: Int = 1) -> [Entry] {
        var entries: [Entry] = []
        var next = firstID
        for turn in 0..<turns {
            entries += self.turn(turn, steps: steps, firstID: next)
            next = firstID + entries.count
        }
        return entries
    }

    /// One turn without its answer when `answered` is false: the turn a run is still working in.
    static func turn(_ number: Int, steps: Int, firstID: Int, answered: Bool = true) -> [Entry] {
        var entries: [Entry] = []
        func id() -> EntryID { EntryID(String(firstID + entries.count)) }
        func at() -> Date { start.addingTimeInterval(Double(firstID + entries.count)) }
        entries.append(Sample.user("Turn \(number): make the proxy retry a failed push, and cover it.", id: id(), at: at()))
        for step in 0..<steps {
            entries.append(
                Sample.assistant(
                    step == 0 ? "I'll read the push path first." : nil,
                    reasoning: "**Step \(step) of turn \(number)**\n\nThe proxy forwards once. A bounded retry fits here.",
                    id: id(), at: at()))
            entries.append(
                Sample.tool("read", arguments: ["path": .string("server/src/git/proxy-\(step).ts")], id: id(), at: at()))
            entries.append(Sample.tool(id: id(), at: at()))
            entries.append(
                Sample.tool(
                    "edit", arguments: ["path": .string("server/src/git/proxy-\(step).ts")],
                    outcome: .succeeded(output: nil), id: id(),
                    details: .object(["patch": .string(TranscriptSamples.patch(added: 24, removed: 3))]), at: at()))
        }
        if answered { entries.append(Sample.assistant(answer(number), id: id(), at: at())) }
        return entries
    }

    static func answer(_ number: Int) -> String {
        """
        ## Turn \(number) is done

        The proxy now retries a push that GitHub answers with `429` or `503`:

        - three tries, doubling from one second
        - a push over 32 MiB is sent once
        - `retry()` gives up after 60 seconds

        ```ts
        const answer = await retry(() => forward(request), { tries: 3, base: 1_000 })
        ```

        | Case | Tries | Result |
        | --- | --- | --- |
        | 429 twice | 3 | passes |
        | 503 forever | 3 | 503 |
        """
    }
}

nonisolated extension SampleState {
    /// One chat of 2,000 entries in 200 finished turns, idle, so a message sent in it plays the sample agent over the
    /// whole transcript.
    static var stress: SampleState {
        var state = SampleState()
        // The whole chat in the first snapshot, as if every older page were already loaded.
        state.snapshotEntries = 2_000
        let session = Sample.session(title: "Two thousand entries", run: .completed("run-stress"))
        state.add(session, preview: "Turn 199 is done", entries: SampleStress.entries(turns: 200, steps: 2))
        return state
    }
}
#endif

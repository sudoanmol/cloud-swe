import Foundation
import Testing

@testable import CloudSWE

/// `TranscriptRows` keeps what it built. These play chats step by step and check that it always returns what a
/// build from nothing returns, and that it builds only what changed.
struct TranscriptRowsTests {
    /// A chat's values, changed one step at a time.
    private struct Chat {
        var entries: [Entry] = []
        var live = LiveState.idle
        var session = Sample.session(run: .completed("run-1"))
        var steers: [TranscriptSteer] = []
        var expanded: Set<String> = []
        var streamed: [EntryID: Date] = [:]
        var nextID = 1_000

        mutating func id() -> EntryID {
            nextID += 1
            return EntryID(String(nextID))
        }

        func date(_ id: EntryID) -> Date { SampleStress.start.addingTimeInterval(Double(id.rawValue) ?? 0) }

        /// When the message streaming now started, which it keeps as it streams, or a new one's own time, as the
        /// server's messages have. One that has committed is over, so the next starts anew.
        var streamStart: Date {
            if let start = live.message?.createdAt, !streamed.values.contains(start) { return start }
            return date(EntryID(String(nextID + 1)))
        }

        func rows(from rows: TranscriptRows) -> [TranscriptRow] {
            rows.rows(
                entries: entries, live: live, session: session, steers: steers, expanded: expanded, streamed: streamed)
        }
    }

    /// A random number source that gives the same numbers for the same seed, so a failure can be played again.
    private struct Dice: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    /// One of each kind.
    private static let outcomes: [ToolOutcome] = [
        .unavailable(reason: "The result is no longer kept."),
        .pending,
        .running(output: "> node --test test/proxy.test.ts"),
        .succeeded(output: Sample.testOutput),
        .failed(.init(message: "Command exited with code 2", output: "proxy.ts(44,7): error TS2304: Cannot find name 'retry'.")),
        .interrupted(.init(reason: "The run was stopped.", output: nil)),
        .uncertain(.init(operationId: OperationID(Sample.uuid(700)), reason: "We can't tell if it finished.", output: nil)),
    ]

    /// One change a chat can see: an entry landing, an outcome changing, the live layer moving, the run changing,
    /// a row opened, an older page, a rewind, a steer.
    private static func step(_ chat: inout Chat, _ dice: inout Dice, _ kept: [TranscriptRow]) {
        switch Int.random(in: 0..<21, using: &dice) {
        case 0:
            let id = chat.id()
            chat.entries.append(Sample.user("Prompt \(id.rawValue)", id: id, at: chat.date(id)))
        case 1:
            let id = chat.id()
            let sent = Entry.Message.Sent(operationId: OperationID("op-\(id.rawValue)"), steered: Bool.random(using: &dice))
            chat.entries.append(Sample.user("Steer \(id.rawValue)", id: id, at: chat.date(id), sent: sent))
        case 2:
            let id = chat.id()
            chat.entries.append(Sample.user("Declined.", id: id, at: chat.date(id), from: .question(Sample.question(state: .declined))))
        case 3, 4:
            let id = chat.id()
            chat.entries.append(
                Sample.assistant(
                    Bool.random(using: &dice) ? "Words \(id.rawValue)" : nil,
                    reasoning: Bool.random(using: &dice) ? "**Thought \(id.rawValue)**\n\nMore." : nil, id: id,
                    at: chat.date(id)))
        case 5, 6, 7, 8:
            let id = chat.id()
            let name = ["read", "bash", "edit", "grep"].randomElement(using: &dice) ?? "bash"
            chat.entries.append(
                Sample.tool(name, outcome: outcomes.randomElement(using: &dice) ?? .pending, id: id, at: chat.date(id)))
        case 9:
            // An entry comes again under its ID, as a tool entry does when its outcome changes.
            guard let index = chat.entries.indices.randomElement(using: &dice),
                let tool = chat.entries[index].toolActivity
            else { return }
            chat.entries[index] = Sample.tool(
                tool.name, outcome: outcomes.randomElement(using: &dice) ?? .pending, id: chat.entries[index].id,
                at: chat.entries[index].createdAt)
        case 10:
            chat.live = Sample.live(
                "Streaming \(Int.random(in: 0..<50, using: &dice))", tools: [], at: chat.streamStart)
        case 19:
            // The streaming message commits: its entry lands under the same start time, marked as streamed. The live
            // layer drops it in the next event, or already has. A message commits once.
            guard let message = chat.live.message, !chat.streamed.values.contains(message.createdAt) else { return }
            let id = chat.id()
            chat.entries.append(Sample.assistant("Streamed \(id.rawValue)", id: id, at: message.createdAt))
            chat.streamed[id] = message.createdAt
            if Bool.random(using: &dice) { chat.live = .idle }
        case 11:
            chat.live = LiveState(
                message: .init(createdAt: chat.streamStart, content: [.reasoning("**Live** thought.")]),
                tools: [Sample.toolActivity(outcome: .running(output: nil), callID: "toolu_live")])
        case 12:
            // The live layer still holds a call whose entry has landed.
            guard let tool = chat.entries.last?.toolActivity else { return }
            chat.live = LiveState(message: nil, tools: [tool])
        case 13:
            chat.live = .idle
        case 14:
            let runs: [RunState] = [
                .idle, .running("run-2"), .completed("run-2"), .cancelled("run-2"), Sample.failure(run: "run-2"),
            ]
            chat.session = Sample.session(run: runs.randomElement(using: &dice) ?? .idle)
        case 15, 16:
            guard let row = kept.randomElement(using: &dice) else { return }
            if chat.expanded.remove(row.id) == nil { chat.expanded.insert(row.id) }
        case 17:
            // An older page lands in front.
            let first = Int(chat.entries.first?.id.rawValue ?? "1000") ?? 1_000
            let count = Int.random(in: 1...6, using: &dice)
            chat.entries = SampleStress.turn(first, steps: 1, firstID: max(1, first - count)).prefix(count) + chat.entries
        case 18:
            // A rewind cuts the newest entries, or a compaction marker lands.
            if Bool.random(using: &dice) {
                chat.entries.removeLast(min(chat.entries.count, Int.random(in: 1...5, using: &dice)))
            } else {
                let id = chat.id()
                chat.entries.append(
                    Entry(id: id, createdAt: chat.date(id), body: TranscriptSamples.compactionMarker.body))
            }
        default:
            let operation = OperationID("op-\(Int.random(in: 0..<4, using: &dice))")
            if let index = chat.steers.firstIndex(where: { $0.operationId == operation }) {
                chat.steers.remove(at: index)
            } else {
                let states: [TranscriptSteer.State] = [.sending, .waiting, .read, .unlisted]
                chat.steers.append(
                    TranscriptSteer(
                        operationId: operation, text: "Steer", images: [],
                        state: states.randomElement(using: &dice) ?? .waiting))
            }
        }
    }

    @Test(arguments: [1, 2, 3, 4, 5, 6, 7, 8] as [UInt64])
    func keptRowsAreTheRowsABuildFromNothingGives(seed: UInt64) {
        var dice = Dice(state: seed)
        var chat = Chat()
        let kept = TranscriptRows()
        var rows: [TranscriptRow] = []
        for step in 0..<600 {
            Self.step(&chat, &dice, rows)
            rows = chat.rows(from: kept)
            let fresh = chat.rows(from: TranscriptRows())
            guard rows == fresh else {
                Issue.record("seed \(seed), step \(step): kept rows differ from a build from nothing")
                return
            }
            // Two rows under one ID is an answer shown twice, or a row SwiftUI leaves out.
            let repeated = Dictionary(grouping: rows, by: \.id).filter { $0.value.count > 1 }.keys.sorted()
            guard repeated.isEmpty else {
                Issue.record("seed \(seed), step \(step): more than one row is called \(repeated)")
                return
            }
        }
        // The chats must be worth the check: turns, groups and open rows all happened.
        #expect(rows.count > 20)
    }

    // MARK: Only what changed is built

    private static let finished = SampleStress.entries(turns: 200, steps: 2)

    @Test func aStreamedWordBuildsNoFinishedTurn() {
        var chat = Chat(entries: Self.finished + SampleStress.turn(200, steps: 2, firstID: 2_001, answered: false))
        chat.session = Sample.session(run: .running("run-2"))
        let kept = TranscriptRows()
        _ = chat.rows(from: kept)
        // Every finished turn, and the running turn up to its last words.
        #expect(kept.turnsBuilt == 201)
        for step in 0..<20 {
            chat.live = Sample.live("Streaming \(step)", tools: [])
            _ = chat.rows(from: kept)
        }
        #expect(kept.turnsBuilt == 201)
    }

    @Test func aNewEntryBuildsOnlyTheRunningTurn() {
        var chat = Chat(entries: Self.finished + SampleStress.turn(200, steps: 2, firstID: 2_001, answered: false))
        chat.session = Sample.session(run: .running("run-2"))
        let kept = TranscriptRows()
        _ = chat.rows(from: kept)
        // A call lands after the turn's last words: nothing kept changes.
        chat.entries.append(Sample.tool(id: "2010", at: chat.date("2010")))
        _ = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 201)
        // Words land: the running turn's kept part grows, and is built once.
        chat.entries.append(Sample.assistant("Between calls.", id: "2011", at: chat.date("2011")))
        _ = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 202)
    }

    @Test func openingARowBuildsOnlyItsTurn() throws {
        var chat = Chat(entries: Self.finished)
        let kept = TranscriptRows()
        let rows = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 200)
        let fold = try #require(rows.first { if case .fold = $0.content { true } else { false } })
        chat.expanded.insert(fold.id)
        let opened = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 201)
        #expect(opened.count > rows.count)
    }

    @Test func anOlderPageBuildsOnlyItsTurns() {
        var chat = Chat(entries: Array(Self.finished[1_000...]))
        let kept = TranscriptRows()
        _ = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 100)
        chat.entries = Array(Self.finished[900...])
        _ = chat.rows(from: kept)
        #expect(kept.turnsBuilt == 110)
    }

    @Test func theSameValuesBuildNothing() {
        let chat = Chat(entries: Self.finished)
        let kept = TranscriptRows()
        _ = chat.rows(from: kept)
        // A copy of the entries in other storage, as a snapshot that changed nothing gives.
        var copy = chat
        copy.entries = Array(Self.finished[...])
        copy.session = Sample.session(run: .completed("run-1"), updatedAt: Sample.now.addingTimeInterval(15))
        _ = copy.rows(from: kept)
        #expect(kept.turnsBuilt == 200)
    }
}

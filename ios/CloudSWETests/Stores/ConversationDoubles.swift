import Foundation
import Synchronization
import Testing

@testable import CloudSWE

/// A clock that moves only when a test advances it, so the store's timers run without waiting on real time.
nonisolated final class ConversationTestClock: Clock, Sendable {
    struct Instant: InstantProtocol {
        let offset: Duration

        func advanced(by duration: Duration) -> Instant { Instant(offset: offset + duration) }
        func duration(to other: Instant) -> Duration { other.offset - offset }
        static func < (lhs: Instant, rhs: Instant) -> Bool { lhs.offset < rhs.offset }
    }

    private struct Sleeper {
        let id: Int
        let deadline: Instant
        let continuation: CheckedContinuation<Void, any Error>
    }

    private struct State {
        var now = Instant(offset: .zero)
        var nextID = 0
        var sleepers: [Sleeper] = []
        var cancelled: Set<Int> = []
    }

    private let state = Mutex(State())

    var now: Instant { state.withLock { $0.now } }
    var minimumResolution: Duration { .zero }
    /// Sleeps waiting on this clock now.
    var sleeping: Int { state.withLock { $0.sleepers.count } }
    /// How long until each waiting sleep is due, soonest first.
    var waits: [Duration] {
        state.withLock { state in state.sleepers.map { state.now.duration(to: $0.deadline) }.sorted() }
    }

    func sleep(until deadline: Instant, tolerance: Duration?) async throws {
        let id = state.withLock { state in
            defer { state.nextID += 1 }
            return state.nextID
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let early: Result<Void, any Error>? = state.withLock { state in
                    if state.cancelled.contains(id) { return .failure(CancellationError()) }
                    if deadline <= state.now { return .success(()) }
                    state.sleepers.append(Sleeper(id: id, deadline: deadline, continuation: continuation))
                    return nil
                }
                if let early { continuation.resume(with: early) }
            }
        } onCancel: {
            let sleeper = state.withLock { state -> Sleeper? in
                state.cancelled.insert(id)
                guard let index = state.sleepers.firstIndex(where: { $0.id == id }) else { return nil }
                return state.sleepers.remove(at: index)
            }
            sleeper?.continuation.resume(throwing: CancellationError())
        }
    }

    /// Moves time forward and wakes every sleep that is due.
    func advance(by duration: Duration) {
        let due = state.withLock { state in
            state.now = state.now.advanced(by: duration)
            let now = state.now
            let due = state.sleepers.filter { $0.deadline <= now }
            state.sleepers.removeAll { $0.deadline <= now }
            return due
        }
        for sleeper in due { sleeper.continuation.resume() }
    }
}

/// A `ConversationFeed` whose streams and history pages the test drives by hand.
nonisolated final class ConversationScriptedFeed: ConversationFeed {
    /// One `events` call: what it asked for, and the stream's far end.
    struct Opened: Sendable {
        let conversation: ConversationRef
        let resume: StreamResume
        let continuation: AsyncThrowingStream<StreamMessage, any Error>.Continuation
    }

    private struct State {
        var opened: [Opened] = []
        /// Indexes into `opened` of the streams whose reader cancelled them.
        var cancelled: Set<Int> = []
        var historyAsked: [PageQuery] = []
        var historyWaiting: [CheckedContinuation<HistoryResponse, any Error>] = []
    }

    private let state = Mutex(State())

    var opened: [Opened] { state.withLock { $0.opened } }
    var historyAsked: [PageQuery] { state.withLock { $0.historyAsked } }

    func wasCancelled(_ index: Int) -> Bool { state.withLock { $0.cancelled.contains(index) } }

    /// Sends a message on the newest stream.
    func send(_ message: StreamMessage) {
        opened.last?.continuation.yield(message)
    }

    /// Ends the newest stream with an error, as a dropped connection does.
    func fail(_ error: any Error) {
        opened.last?.continuation.finish(throwing: error)
    }

    /// Answers the oldest history request still waiting.
    func answerHistory(_ result: Result<HistoryResponse, any Error>) {
        let waiting = state.withLock { state in
            state.historyWaiting.isEmpty ? nil : state.historyWaiting.removeFirst()
        }
        waiting?.resume(with: result)
    }

    func snapshot(of conversation: ConversationRef) async throws -> Snapshot {
        Issue.record("The store reads snapshots off the stream, not this route")
        throw ServiceError.noAnswer
    }

    func history(of conversation: ConversationRef, _ query: PageQuery) async throws -> HistoryResponse {
        try await withCheckedThrowingContinuation { continuation in
            state.withLock { state in
                state.historyAsked.append(query)
                state.historyWaiting.append(continuation)
            }
        }
    }

    func events(of conversation: ConversationRef, resume: StreamResume) -> AsyncThrowingStream<StreamMessage, any Error> {
        let (stream, continuation) = AsyncThrowingStream<StreamMessage, any Error>.makeStream()
        let index = state.withLock { state in
            state.opened.append(Opened(conversation: conversation, resume: resume, continuation: continuation))
            return state.opened.count - 1
        }
        continuation.onTermination = { [weak self] termination in
            if case .cancelled = termination { self?.state.withLock { _ = $0.cancelled.insert(index) } }
        }
        return stream
    }
}

/// Lets the store's tasks run until `condition` holds, without waiting on real time. Throws, failing the test, if it
/// never does, so the test stops before reading state that isn't there.
@MainActor
func eventually(_ condition: () -> Bool) async throws {
    for _ in 0..<10_000 {
        if condition() { return }
        await Task.yield()
    }
    throw ConditionNeverHeld()
}

struct ConditionNeverHeld: Error, CustomStringConvertible {
    var description: String { "The condition never held while the store's tasks ran" }
}

/// Lets every task that is ready run, so a test can check that nothing happened.
@MainActor
func settle() async {
    for _ in 0..<200 { await Task.yield() }
}

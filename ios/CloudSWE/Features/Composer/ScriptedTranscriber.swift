#if DEBUG
import Foundation
import Synchronization

/// A transcriber that plays fixed events, for the gallery and tests. `finish()` settles `final` and ends the stream.
nonisolated final class ScriptedTranscriber: Transcribing {
    private let script: [TranscriptionEvent]
    private let final: String
    private let failure: (any Error & Sendable)?
    private let stream = Mutex<AsyncThrowingStream<TranscriptionEvent, any Error>.Continuation?>(nil)
    private let calls = Mutex<[String]>([])

    init(_ script: [TranscriptionEvent], final: String, failure: (any Error & Sendable)? = nil) {
        self.script = script
        self.final = final
        self.failure = failure
    }

    /// `start`, `finish` and `cancel`, in the order they were called.
    var log: [String] { calls.withLock { $0 } }

    func start() async throws -> AsyncThrowingStream<TranscriptionEvent, any Error> {
        calls.withLock { $0.append("start") }
        if let failure { throw failure }
        let (events, continuation) = AsyncThrowingStream<TranscriptionEvent, any Error>.makeStream()
        for event in script { continuation.yield(event) }
        stream.withLock { $0 = continuation }
        return events
    }

    func finish() async {
        calls.withLock { $0.append("finish") }
        let continuation = stream.withLock { $0.take() }
        continuation?.yield(.words(settled: final, volatile: ""))
        continuation?.finish()
    }

    func cancel() async {
        calls.withLock { $0.append("cancel") }
        stream.withLock { $0.take() }?.finish()
    }
}
#endif

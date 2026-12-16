#if DEBUG
import Foundation
import Synchronization

/// A transcriber that plays fixed events, for the gallery and tests. `finish()` settles `final` and ends the stream.
nonisolated final class ScriptedTranscriber: Transcribing {
    private let script: [TranscriptionEvent]
    private let final: String
    private let failure: (any Error & Sendable)?
    /// The time between events. Nil plays them all at once.
    private let pace: Duration?
    /// Holds `start()` until released, as the first use does while it asks for the microphone.
    private let startup: SampleGate?
    private let stream = Mutex<AsyncThrowingStream<TranscriptionEvent, any Error>.Continuation?>(nil)
    private let calls = Mutex<[String]>([])

    /// With a `pace` the script plays one event at a time and starts over at its end, so the wave can be watched
    /// moving without a microphone.
    init(
        _ script: [TranscriptionEvent], final: String, failure: (any Error & Sendable)? = nil, pace: Duration? = nil,
        startup: SampleGate? = nil
    ) {
        self.script = script
        self.final = final
        self.failure = failure
        self.pace = pace
        self.startup = startup
    }

    /// `start`, `finish` and `cancel`, in the order they were called.
    var log: [String] { calls.withLock { $0 } }

    func start() async throws -> AsyncThrowingStream<TranscriptionEvent, any Error> {
        calls.withLock { $0.append("start") }
        try? await startup?.pass()
        if let failure { throw failure }
        let (events, continuation) = AsyncThrowingStream<TranscriptionEvent, any Error>.makeStream()
        stream.withLock { $0 = continuation }
        guard let pace, !script.isEmpty else {
            for event in script { continuation.yield(event) }
            return events
        }
        let script = script
        let playing = Task {
            while !Task.isCancelled {
                for event in script {
                    continuation.yield(event)
                    try? await Task.sleep(for: pace)
                    if Task.isCancelled { return }
                }
            }
        }
        continuation.onTermination = { _ in playing.cancel() }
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

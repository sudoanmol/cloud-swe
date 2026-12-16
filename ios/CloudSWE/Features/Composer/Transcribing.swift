import Foundation

/// What a transcriber reports while it listens.
nonisolated enum TranscriptionEvent: Equatable, Sendable {
    /// Everything heard so far: the words that won't change, then the ones that still may.
    case words(settled: String, volatile: String)
    /// How loud the voice is now, from 0 to 1, for the wave.
    case level(Double)
}

nonisolated enum TranscriptionError: Error, Equatable {
    case microphoneDenied
    case unavailable
    case unsupportedLanguage
}

/// Turns speech into text for the composer. The app uses `OnDeviceTranscriber`, which never sends audio anywhere; a
/// cloud transcriber can replace it later behind this protocol.
nonisolated protocol Transcribing: AnyObject, Sendable {
    /// Starts listening. Events arrive until `finish()` or `cancel()`; after `finish()` the last `words` event holds
    /// every word heard, settled, and then the stream ends. It may take a while to get ready. Stopped meanwhile, it
    /// either throws `CancellationError` without turning the microphone on, or returns listening, for the caller to
    /// stop again.
    func start() async throws -> AsyncThrowingStream<TranscriptionEvent, any Error>
    /// Stops listening and settles the words still in flight.
    func finish() async
    /// Stops listening and drops what was heard.
    func cancel() async
}

extension TranscriptionError {
    var message: String {
        switch self {
        case .microphoneDenied: "Allow the microphone in Settings to dictate a message."
        case .unavailable: "Dictation isn't available on this iPhone."
        case .unsupportedLanguage: "Dictation doesn't support your iPhone's language yet."
        }
    }
}

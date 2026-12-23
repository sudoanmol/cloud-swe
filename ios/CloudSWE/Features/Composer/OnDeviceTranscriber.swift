import AVFAudio
import Foundation
import Speech
import os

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

    var message: String {
        switch self {
        case .microphoneDenied: "Allow the microphone in Settings to dictate a message."
        case .unavailable: "Dictation isn't available on this iPhone."
        case .unsupportedLanguage: "Dictation doesn't support your iPhone's language yet."
        }
    }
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

/// Dictation with `SpeechAnalyzer` and `SpeechTranscriber`, entirely on the iPhone: the microphone's audio goes to the
/// on-device model and nowhere else. The language model for the iPhone's language is downloaded once if missing.
actor OnDeviceTranscriber: Transcribing {
    private struct Running {
        let engine: AVAudioEngine
        let analyzer: SpeechAnalyzer
        let inputs: AsyncStream<AnalyzerInput>.Continuation
        let results: Task<Void, Never>
    }

    private var running: Running?
    /// Counts the stops, so a `start()` still getting ready when one arrives gives up before the microphone is on.
    private var stops = 0

    func start() async throws -> AsyncThrowingStream<TranscriptionEvent, any Error> {
        await cancel()
        let stops = stops
        guard await AVAudioApplication.requestRecordPermission() else { throw TranscriptionError.microphoneDenied }
        guard SpeechTranscriber.isAvailable else { throw TranscriptionError.unavailable }
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current) else {
            throw TranscriptionError.unsupportedLanguage
        }
        let transcriber = SpeechTranscriber(
            locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults],
            attributeOptions: [])
        if let install = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await install.downloadAndInstall()
        }
        // The permission prompt and the download can take long enough for the person to leave.
        guard stops == self.stops else { throw CancellationError() }

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let converter = try await AnalyzerInputConverter.converter(compatibleWith: [transcriber])
        let (inputs, inputContinuation) = AsyncStream<AnalyzerInput>.makeStream()
        let (events, eventContinuation) = AsyncThrowingStream<TranscriptionEvent, any Error>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.start(inputSequence: inputs)
        guard stops == self.stops else {
            inputContinuation.finish()
            await analyzer.cancelAndFinishNow()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            throw CancellationError()
        }

        let results = Task {
            var settled = ""
            do {
                for try await result in transcriber.results {
                    let text = String(result.text.characters)
                    if result.isFinal {
                        settled += text
                        eventContinuation.yield(.words(settled: settled, volatile: ""))
                    } else {
                        eventContinuation.yield(.words(settled: settled, volatile: text))
                    }
                }
                eventContinuation.finish()
            } catch {
                eventContinuation.finish(throwing: error)
            }
        }

        let engine = AVAudioEngine()
        let input = engine.inputNode
        do {
            let format = input.outputFormat(forBus: 0)
            try input.installAudioTap(
                onBus: 0, bufferSize: 2048, format: format,
                tapProvider: Self.tap(
                    converter: converter, sampleRate: format.sampleRate, inputs: inputContinuation,
                    events: eventContinuation))
            engine.prepare()
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            inputContinuation.finish()
            await analyzer.cancelAndFinishNow()
            results.cancel()
            throw error
        }
        running = Running(engine: engine, analyzer: analyzer, inputs: inputContinuation, results: results)
        return events
    }

    func finish() async {
        await stop { running in
            do {
                try await running.analyzer.finalizeAndFinishThroughEndOfInput()
            } catch {
                await running.analyzer.cancelAndFinishNow()
            }
            await running.results.value
        }
    }

    func cancel() async {
        await stop { running in
            await running.analyzer.cancelAndFinishNow()
            running.results.cancel()
        }
    }

    /// Turns the microphone off, then lets `end` settle or drop the words.
    private func stop(_ end: (Running) async -> Void) async {
        stops += 1
        guard let running else { return }
        self.running = nil
        running.engine.stop()
        running.engine.inputNode.removeTap(onBus: 0)
        running.inputs.finish()
        await end(running)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// The microphone tap. It runs on the audio thread, so it is made outside the actor and isolated to nothing.
    private nonisolated static func tap(
        converter: AnalyzerInputConverter,
        sampleRate: Double,
        inputs: AsyncStream<AnalyzerInput>.Continuation,
        events: AsyncThrowingStream<TranscriptionEvent, any Error>.Continuation
    ) -> @Sendable (AVReadOnlyAudioPCMBuffer, AVAudioTime) -> Void {
        nonisolated(unsafe) let converter = converter
        let meter = OSAllocatedUnfairLock(initialState: VoiceMeter())
        return { buffer, time in
            let heard = samples(of: buffer)
            for level in meter.withLock({ $0.hear(heard, sampleRate: sampleRate) }) {
                events.yield(.level(level))
            }
            guard let converted = try? converter.convert(AVAudioPCMBuffer(copying: buffer), at: time) else { return }
            for input in converted { inputs.yield(input) }
        }
    }

    /// The buffer's first channel, which `VoiceMeter` measures loudness from.
    private nonisolated static func samples(of buffer: AVReadOnlyAudioPCMBuffer) -> [Float] {
        guard case .float(let samples) = buffer.channelData(0) else { return [] }
        let count = min(Int(buffer.frameLength), samples.count)
        return (0..<count).map { samples[$0] }
    }
}

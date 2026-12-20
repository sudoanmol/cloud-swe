import Foundation
import Observation

/// One background command's output. It reads from a byte offset: the first read replaces the text, and each later read
/// appends what the command wrote since. While the screen is open and the command runs, `follow()` reads again every
/// couple of seconds: the protocol lets an open output view keep the sandbox awake. It stops when the command ends or
/// the screen closes, and a pull to refresh reads at once.
///
/// The output is held as its newest `keptBytes`, like a terminal's scrollback, in chunks of lines: a read changes only
/// the last chunk and adds new ones, so the screen redraws the new text and not the whole log.
@Observable
final class BackgroundOutputModel {
    struct Loaded {
        var command: BackgroundCommand
        /// The output held, oldest first.
        var chunks: [BackgroundOutputChunk]
        /// Output older than the newest `keptBytes` was dropped from the front.
        var isTrimmed: Bool
        /// The read was a live one: the command is still running and the text can grow.
        var isLive: Bool
        /// The answer left out output older than its window, so the screen says it was cut short.
        var hasSkippedOutput: Bool
        /// Why a refresh or follow read failed while output stayed on screen.
        var refreshFailure: ServiceError?
    }

    enum LoadState {
        case loading
        case failed(ServiceError)
        case loaded(Loaded)
    }

    private(set) var state: LoadState = .loading
    /// Bytes of output taken in so far; it grows with every read that brought some.
    private(set) var received = 0
    private(set) var isLoading = false

    private let session: SessionID
    private let commandID: BackgroundCommandID
    private let service: any CloudService
    @ObservationIgnored private var nextOffset = 0
    @ObservationIgnored private var heldBytes = 0
    @ObservationIgnored private var nextChunkID = 0
    @ObservationIgnored private var hasStarted = false
    @ObservationIgnored private let sleep: (Duration) async throws -> Void

    /// How long to wait between reads of a command whose sandbox is awake, and of one that isn't: the saved tail of a
    /// sleeping sandbox changes only when it wakes, and reading it never wakes it.
    static let liveInterval: Duration = .seconds(2)
    static let savedInterval: Duration = .seconds(10)

    /// How much output is held: four live reads' worth (each brings at most 64 KB).
    static let keptBytes = 256 * 1024
    static let linesPerChunk = 50

    init(
        session: SessionID, commandID: BackgroundCommandID, service: any CloudService,
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.session = session
        self.commandID = commandID
        self.service = service
        self.sleep = sleep
    }

    private var loadedValue: Loaded? {
        if case .loaded(let loaded) = state { loaded } else { nil }
    }

    var command: BackgroundCommand? { loadedValue?.command }
    var chunks: [BackgroundOutputChunk] { loadedValue?.chunks ?? [] }
    var isTrimmed: Bool { loadedValue?.isTrimmed ?? false }
    var isLive: Bool { loadedValue?.isLive ?? false }
    var hasSkippedOutput: Bool { loadedValue?.hasSkippedOutput ?? false }

    var failure: ServiceError? {
        switch state {
        case .loading: nil
        case .failed(let error): error
        case .loaded(let loaded): loaded.refreshFailure
        }
    }

    /// The output held, as one string: for copying, never for drawing.
    var text: String {
        chunks.flatMap(\.lines).joined(separator: "\n")
    }

    var hasOutput: Bool { !chunks.isEmpty }

    /// Whether the command was still running at the last read.
    var isRunning: Bool {
        command.map { SessionPanelText.isOpen($0.state) } ?? false
    }

    /// Reads new output on a timer for as long as the command runs. Run it in the screen's `.task`, after `load()`:
    /// closing the screen cancels it. It stops for good when the command ends, or when the server no longer knows it.
    func follow() async {
        while isRunning, !Task.isCancelled {
            do { try await sleep(isLive ? Self.liveInterval : Self.savedInterval) } catch { return }
            if Task.isCancelled { return }
            await fetch(from: nextOffset, replacing: false)
            if failure?.code == .backgroundCommandNotFound { return }
        }
    }

    /// The first read, on open. Later opens of the same screen make a new model and read again.
    func load() async {
        guard !hasStarted else { return }
        hasStarted = true
        await fetch(from: 0, replacing: true)
    }

    /// A pull to refresh: asks for everything after the text already held.
    func refresh() async {
        await fetch(from: nextOffset, replacing: false)
    }

    /// Try again after the first read or a refresh failed.
    func retry() async {
        if case .failed = state { state = .loading }
        await fetch(from: 0, replacing: true)
    }

    private func fetch(from offset: Int, replacing: Bool) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let answer = try await service.backgroundOutput(
                of: commandID, in: session, BackgroundOutputQuery(offset: offset))
            BackgroundCommandReads.hand(answer.command, in: session)
            let answerEnd = answer.offset + answer.text.utf8.count
            if replacing {
                var held: [BackgroundOutputChunk] = []
                heldBytes = 0
                var trimmed = false
                append(answer.text, to: &held, trimmed: &trimmed)
                nextOffset = answerEnd
                state = .loaded(
                    Loaded(
                        command: answer.command, chunks: held, isTrimmed: trimmed, isLive: answer.live,
                        hasSkippedOutput: answer.skippedBytes > 0, refreshFailure: nil
                    ))
            } else {
                var current = loadedValue ?? Loaded(
                    command: answer.command, chunks: [], isTrimmed: false, isLive: answer.live,
                    hasSkippedOutput: answer.skippedBytes > 0, refreshFailure: nil
                )
                current.command = answer.command
                current.isLive = answer.live
                current.refreshFailure = nil
                if answer.offset > nextOffset { current.hasSkippedOutput = true }
                if answer.offset >= nextOffset {
                    append(answer.text, to: &current.chunks, trimmed: &current.isTrimmed)
                }
                nextOffset = max(nextOffset, answerEnd)
                state = .loaded(current)
            }
        } catch is CancellationError {
            // The screen went away; the next opening reads again.
        } catch {
            let error = ServiceError(thrown: error)
            if case .loaded(var current) = state {
                current.refreshFailure = error
                state = .loaded(current)
            } else {
                state = .failed(error)
            }
        }
    }

    // MARK: Held output

    /// Adds text to the last line and lines after it, then drops the oldest output past `keptBytes`.
    private func append(_ text: String, to held: inout [BackgroundOutputChunk], trimmed: inout Bool) {
        guard !text.isEmpty else { return }
        received += text.utf8.count
        var pieces = text.split(separator: "\n", omittingEmptySubsequences: false)[...]
        if held.isEmpty { held.append(newChunk()) }
        let first = pieces.removeFirst()
        held[held.count - 1].lines[held[held.count - 1].lines.count - 1] += first
        held[held.count - 1].bytes += first.utf8.count
        heldBytes += first.utf8.count
        for piece in pieces {
            if held[held.count - 1].lines.count >= Self.linesPerChunk { held.append(newChunk(lines: [])) }
            held[held.count - 1].lines.append(String(piece))
            // A line's newline counts with it.
            held[held.count - 1].bytes += piece.utf8.count + 1
            heldBytes += piece.utf8.count + 1
        }
        trim(&held, trimmed: &trimmed)
    }

    /// Drops the oldest output past `keptBytes` and no more: whole chunks, then whole lines, then the front of a line
    /// too long to keep whole. A line is never dropped when cutting its front is enough, so one long line followed by
    /// a newline stays on screen.
    private func trim(_ held: inout [BackgroundOutputChunk], trimmed: inout Bool) {
        guard heldBytes > Self.keptBytes else { return }
        trimmed = true
        var excess = heldBytes - Self.keptBytes
        func drop(_ bytes: Int, from chunk: inout BackgroundOutputChunk) {
            chunk.bytes -= bytes
            heldBytes -= bytes
            excess -= bytes
        }
        while held.count > 1, held[0].bytes <= excess {
            let bytes = held.removeFirst().bytes
            heldBytes -= bytes
            excess -= bytes
        }
        // A line's newline goes with it.
        while held[0].lines.count > 1, held[0].lines[0].utf8.count + 1 <= excess {
            drop(held[0].lines.removeFirst().utf8.count + 1, from: &held[0])
        }
        guard excess > 0 else { return }
        // The cut moves on to the start of a character, so no half of one is left to draw as a replacement mark.
        let line = held[0].lines[0].utf8
        var cut = line.index(line.startIndex, offsetBy: excess, limitedBy: line.endIndex) ?? line.endIndex
        while cut < line.endIndex, UTF8.isContinuation(line[cut]) { line.formIndex(after: &cut) }
        let dropped = line.distance(from: line.startIndex, to: cut)
        held[0].lines[0] = String(Substring(line[cut...]))
        drop(dropped, from: &held[0])
    }

    private func newChunk(lines: [String] = [""]) -> BackgroundOutputChunk {
        defer { nextChunkID += 1 }
        return BackgroundOutputChunk(id: nextChunkID, lines: lines, bytes: 0)
    }
}

/// Up to `BackgroundOutputModel.linesPerChunk` lines of output, drawn as one block. Only the last chunk grows.
nonisolated struct BackgroundOutputChunk: Identifiable, Hashable, Sendable {
    let id: Int
    fileprivate(set) var lines: [String]
    /// UTF-8 bytes of the lines, each with its newline.
    fileprivate(set) var bytes: Int
}

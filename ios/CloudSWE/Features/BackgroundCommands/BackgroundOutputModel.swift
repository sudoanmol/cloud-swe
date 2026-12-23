import Foundation
import Observation

/// One background command's output. Each read appends what the command wrote since the last byte held. While the screen
/// is open and the command runs, `follow()` reads again every couple of seconds: the protocol lets an open output view
/// keep the sandbox awake. It stops when the command ends or the screen closes, and a pull to refresh reads at once.
///
/// The output is held as its newest `keptBytes`, like a terminal's scrollback, in chunks of lines: a read changes only
/// the last chunk and adds new ones, so the screen redraws the new text and not the whole log.
@Observable
final class BackgroundOutputModel {
    private(set) var command: BackgroundCommand?
    /// The output held, oldest first.
    private(set) var chunks: [BackgroundOutputChunk] = []
    /// Output older than the newest `keptBytes` was dropped from the front.
    private(set) var isTrimmed = false
    /// Bytes of output taken in so far; it grows with every read that brought some.
    private(set) var received = 0
    /// The read was a live one: the command is still running and the text can grow.
    private(set) var isLive = false
    /// The server left out output older than its window.
    private(set) var hasSkippedOutput = false
    private(set) var failure: ServiceError?

    private let session: SessionID
    private let commandID: BackgroundCommandID
    private let service: any CloudService
    private let looks: BackgroundCommandLooks
    private let sleep: (Duration) async throws -> Void
    @ObservationIgnored private var nextOffset = 0
    @ObservationIgnored private var isReading = false

    /// How long to wait between reads of a command whose sandbox is awake, and of one that isn't: the saved tail of a
    /// sleeping sandbox changes only when it wakes, and reading it never wakes it.
    static let liveInterval: Duration = .seconds(2)
    static let savedInterval: Duration = .seconds(10)

    /// How much output is held: four live reads' worth (each brings at most 64 KB).
    static let keptBytes = 256 * 1024
    static let linesPerChunk = 50

    init(
        session: SessionID, commandID: BackgroundCommandID, service: any CloudService,
        looks: BackgroundCommandLooks = .shared,
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.session = session
        self.commandID = commandID
        self.service = service
        self.looks = looks
        self.sleep = sleep
    }

    /// The output held, as one string: for copying, never for drawing.
    var text: String {
        chunks.flatMap(\.lines).joined(separator: "\n")
    }

    var hasOutput: Bool { !chunks.isEmpty }

    /// Whether the command was still running at the last read.
    var isRunning: Bool { command?.isOpen == true }

    /// Reads new output on a timer for as long as the command runs. Run it in the screen's `.task`: closing the screen
    /// cancels it. It stops for good when the command ends, or when the server no longer knows it.
    func follow() async {
        while isRunning, !Task.isCancelled {
            do { try await sleep(isLive ? Self.liveInterval : Self.savedInterval) } catch { return }
            if Task.isCancelled { return }
            await read()
            if failure?.code == .backgroundCommandNotFound { return }
        }
    }

    /// Reads what came after the output held: on open, on pull to refresh, and to try again.
    func read() async {
        guard !isReading else { return }
        isReading = true
        defer { isReading = false }
        do {
            let answer = try await service.backgroundOutput(
                of: commandID, in: session, from: nextOffset)
            command = answer.command
            looks.add(answer.command)
            isLive = answer.live
            // An answer from before the output held is a repeat.
            if answer.offset >= nextOffset {
                if answer.offset > nextOffset { hasSkippedOutput = true }
                append(answer.text)
                nextOffset = answer.offset + answer.text.utf8.count
            }
            failure = nil
        } catch is CancellationError {
            // The screen went away; the next opening reads again.
        } catch {
            failure = ServiceError(thrown: error)
        }
    }

    // MARK: Held output

    /// Adds text to the last line and lines after it, then drops the oldest output past `keptBytes`.
    private func append(_ text: String) {
        guard !text.isEmpty else { return }
        received += text.utf8.count
        var held = chunks.isEmpty ? [BackgroundOutputChunk(id: 0, lines: [""])] : chunks
        var pieces = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        held[held.count - 1].lines[held[held.count - 1].lines.count - 1] += pieces.removeFirst()
        for piece in pieces {
            if held[held.count - 1].lines.count >= Self.linesPerChunk {
                held.append(BackgroundOutputChunk(id: held[held.count - 1].id + 1, lines: []))
            }
            held[held.count - 1].lines.append(piece)
        }
        trim(&held)
        chunks = held
    }

    /// Drops the oldest output past `keptBytes` and no more: whole chunks, then whole lines, then the front of a line
    /// too long to keep whole. A line is never dropped when cutting its front is enough, so one long line followed by
    /// a newline stays on screen.
    private func trim(_ held: inout [BackgroundOutputChunk]) {
        // Every line is counted with a newline, which the last one doesn't have.
        var excess = held.reduce(-1) { $0 + $1.bytes } - Self.keptBytes
        guard excess > 0 else { return }
        isTrimmed = true
        while held.count > 1, held[0].bytes <= excess {
            excess -= held.removeFirst().bytes
        }
        while held[0].lines.count > 1, held[0].lines[0].utf8.count + 1 <= excess {
            excess -= held[0].lines.removeFirst().utf8.count + 1
        }
        guard excess > 0 else { return }
        // The cut moves on to the start of a character, so no half of one is left to draw as a replacement mark.
        let kept = held[0].lines[0].utf8.dropFirst(excess).drop(while: UTF8.isContinuation)
        held[0].lines[0] = String(Substring(kept))
    }
}

/// Up to `BackgroundOutputModel.linesPerChunk` lines of output, drawn as one block. Only the last chunk grows.
nonisolated struct BackgroundOutputChunk: Identifiable, Hashable, Sendable {
    let id: Int
    fileprivate(set) var lines: [String]

    /// The lines in UTF-8, each with a newline.
    fileprivate var bytes: Int { lines.reduce(0) { $0 + $1.utf8.count + 1 } }
}

import Foundation
import Observation

/// One background command's output. It reads from a byte offset: the first read replaces the text, and each later read
/// appends what the command wrote since. While the screen is open and the command runs, `follow()` reads again every
/// couple of seconds: the protocol lets an open output view keep the sandbox awake. It stops when the command ends or
/// the screen closes, and a pull to refresh reads at once.
@Observable
final class BackgroundOutputModel {
    private(set) var command: BackgroundCommand?
    private(set) var text = ""
    /// The read was a live one: the command is still running and the text can grow.
    private(set) var isLive = false
    /// The answer left out output older than its window, so the screen says it was cut short.
    private(set) var hasSkippedOutput = false
    private(set) var isLoading = false
    private(set) var failure: ServiceError?

    private let session: SessionID
    private let commandID: BackgroundCommandID
    private let service: any CloudService
    @ObservationIgnored private var nextOffset = 0
    @ObservationIgnored private var loaded = false
    @ObservationIgnored private let sleep: (Duration) async throws -> Void

    /// How long to wait between reads of a command whose sandbox is awake, and of one that isn't: the saved tail of a
    /// sleeping sandbox changes only when it wakes, and reading it never wakes it.
    static let liveInterval: Duration = .seconds(2)
    static let savedInterval: Duration = .seconds(10)

    init(
        session: SessionID, commandID: BackgroundCommandID, service: any CloudService,
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.session = session
        self.commandID = commandID
        self.service = service
        self.sleep = sleep
    }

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
        guard !loaded else { return }
        loaded = true
        await fetch(from: 0, replacing: true)
    }

    /// A pull to refresh: asks for everything after the text already held.
    func refresh() async {
        await fetch(from: nextOffset, replacing: false)
    }

    /// Try again after the first read failed.
    func retry() async {
        await fetch(from: 0, replacing: true)
    }

    private func fetch(from offset: Int, replacing: Bool) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let answer = try await service.backgroundOutput(
                of: commandID, in: session, BackgroundOutputQuery(offset: offset))
            command = answer.command
            BackgroundCommandReads.post(answer.command, in: session)
            isLive = answer.live
            if replacing {
                text = answer.text
                hasSkippedOutput = answer.skippedBytes > 0
            } else {
                if answer.offset > nextOffset { hasSkippedOutput = true }
                if answer.offset >= nextOffset { text += answer.text }
            }
            nextOffset = max(nextOffset, answer.offset + answer.text.utf8.count)
            failure = nil
        } catch is CancellationError {
            // The screen went away; the next opening reads again.
        } catch {
            failure = ServiceError(thrown: error)
        }
    }
}

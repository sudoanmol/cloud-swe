import Foundation
import Observation

/// One background command's output. It reads from a byte offset: the first read replaces the text, and a pull to
/// refresh appends what the command wrote since. It never polls, because a live read keeps the sandbox awake.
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

    init(session: SessionID, commandID: BackgroundCommandID, service: any CloudService) {
        self.session = session
        self.commandID = commandID
        self.service = service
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

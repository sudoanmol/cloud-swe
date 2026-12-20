import Foundation
import Observation

/// One conversation's transcript, kept live from its event stream. Screens read it; all stream rules live in
/// `ConversationState`, and this class only opens, watches and reopens the stream.
///
/// What screens read (`session`, `entries`, `live` and the rest) are stored properties of their own, each written
/// only when its value changed. So a streamed word redraws what reads `live`, and a heartbeat that changed nothing
/// redraws nothing: with one observed state, every event redrew every reader.
@Observable
final class ConversationStore {
    enum Connection: Hashable, Sendable {
        /// Not started, or stopped.
        case idle
        /// Opening the first stream after `start()`.
        case connecting
        /// Events are arriving.
        case live
        /// The stream dropped or went silent, and a new one is being opened.
        case reconnecting
        /// The server refused the sign-in token. The store has stopped; the app goes back to sign-in.
        case signedOut
        /// The server answered the stream with a refusal that trying again won't change, such as a deleted session's
        /// 404. The store has stopped; `start()` tries again. The message is the server's, safe to show.
        case refused(String)
    }

    /// About twice the server's 15-second heartbeat. This long without any event means the connection is dead (rule 4).
    static let silenceLimit: Duration = .seconds(30)
    /// The wait before each reconnect after a stream throws or ends, growing per failure in a row.
    static let backoff: [Duration] = [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15)]
    /// A connection counts as healthy, and resets the backoff, once it has delivered this many events. One is not
    /// enough: a server that sends its snapshot and then drops would otherwise be asked again every second.
    static let healthyAfter = 2

    /// The stream's rules and what they hold. Not observed: `publish()` copies what changed into the properties
    /// below.
    @ObservationIgnored private(set) var state: ConversationState
    /// Null until the first event arrives.
    private(set) var session: Session?
    private(set) var entries: [Entry]
    private(set) var live: LiveState
    /// A held tool entry's outcome is unknown: the header says the chat is checking.
    private(set) var holdsUncertainTool: Bool
    private(set) var connection: Connection
    private(set) var isLoadingOlder = false
    /// Entries older than the first held one can be fetched.
    private var hasOlder: Bool
    private var conversationID: ConversationID

    private enum Transport {
        enum StreamPhase { case connecting, live, reconnecting }

        case idle
        case streaming(
            phase: StreamPhase, generation: Int, stream: Task<Void, Never>, watchdog: Task<Void, Never>, received: Int,
            failures: Int)
        case backingOff(generation: Int, retry: Task<Void, Never>, failures: Int)
        case signedOut
        case refused(String)

        var connection: Connection {
            switch self {
            case .idle: .idle
            case .streaming(.connecting, _, _, _, _, _): .connecting
            case .streaming(.live, _, _, _, _, _): .live
            case .streaming(.reconnecting, _, _, _, _, _), .backingOff: .reconnecting
            case .signedOut: .signedOut
            case .refused(let message): .refused(message)
            }
        }

        func cancelTasks() {
            switch self {
            case .streaming(_, _, let stream, let watchdog, _, _):
                stream.cancel()
                watchdog.cancel()
            case .backingOff(_, let retry, _):
                retry.cancel()
            case .idle, .signedOut, .refused:
                break
            }
        }
    }

    private enum OlderLoad {
        case idle
        case loading(task: Task<Void, Never>, askedAgain: Bool)
    }

    @ObservationIgnored private let sessionID: SessionID
    @ObservationIgnored private let feed: (any ConversationFeed)?
    @ObservationIgnored private let clock: any Clock<Duration>
    @ObservationIgnored private var transport: Transport = .idle
    @ObservationIgnored private var olderLoad: OlderLoad = .idle
    /// Bumped on every open and stop, so a callback from an older stream, watchdog or retry does nothing.
    @ObservationIgnored private var nextGeneration = 0

    init(feed: any ConversationFeed, conversation: ConversationRef, clock: any Clock<Duration> = ContinuousClock()) {
        self.feed = feed
        self.clock = clock
        sessionID = conversation.session
        let state = ConversationState(conversation: conversation.conversation)
        self.state = state
        (session, entries, live) = (state.session, state.entries, state.live)
        (holdsUncertainTool, hasOlder, conversationID) = (false, false, state.conversation)
        connection = .idle
    }

    /// Shows a snapshot and never connects: for the screen gallery and previews.
    init(snapshot: Snapshot, connection: Connection = .live) {
        feed = nil
        clock = ContinuousClock()
        sessionID = snapshot.session.id
        let state = ConversationState(snapshot: snapshot)
        self.state = state
        (session, entries, live) = (state.session, state.entries, state.live)
        (holdsUncertainTool, hasOlder, conversationID) = (state.holdsUncertainTool, false, state.conversation)
        self.connection = connection
    }

    isolated deinit {
        transport.cancelTasks()
        cancelOlderLoad()
    }

    /// The conversation shown. It changes when the session is rewound.
    var conversation: ConversationRef { ConversationRef(session: sessionID, conversation: conversationID) }
    var canLoadOlder: Bool { feed != nil && hasOlder && !isLoadingOlder }

    /// Shows what the rules now hold. Each property is written only when it changed, and comparing is cheap when it
    /// didn't: an array that wasn't touched shares its storage with the copy here.
    private func publish() {
        if session != state.session { session = state.session }
        if live != state.live { live = state.live }
        if entries != state.entries {
            entries = state.entries
            let uncertain = state.holdsUncertainTool
            if holdsUncertainTool != uncertain { holdsUncertainTool = uncertain }
        }
        let older = state.nextCursor != nil
        if hasOlder != older { hasOlder = older }
        if conversationID != state.conversation { conversationID = state.conversation }
    }

    /// Opens the stream. After `stop()`, it resumes from what is held (rule 8). After a refusal, it tries again.
    func start() {
        guard feed != nil else { return }
        switch transport {
        case .idle, .refused: break
        case .streaming, .backingOff, .signedOut: return
        }
        open(state.resume, phase: .connecting, failures: 0)
    }

    /// Drops the connection and opens a new one now, resuming from what is held (rules 6 and 8), with the backoff
    /// reset. For when the old one can't be trusted or a wait is pointless: the network changed, the app came back
    /// to the foreground while a retry was waiting, or a request found the chat moved to another conversation. Does
    /// nothing while stopped, so a chat that isn't on screen stays closed.
    func reconnect() {
        guard feed != nil else { return }
        switch transport {
        case .streaming, .backingOff: break
        case .idle, .refused, .signedOut: return
        }
        open(state.resume, phase: .reconnecting, failures: 0)
    }

    /// The app came back to the foreground. A stopped store stays stopped (`start()` is the screen's to call), a live
    /// one is left alone, and one waiting out a backoff tries at once instead of finishing the wait.
    func foregrounded() {
        guard case .backingOff = transport else { return }
        reconnect()
    }

    /// Closes the stream, as when the app goes to the background. What is held stays.
    func stop() {
        guard case .signedOut = transport else {
            transition(to: .idle)
            return
        }
    }

    /// Tells the store about a rewind this app made, from its receipt, so the move to the new conversation drops the
    /// cut entries and continues without a snapshot when it can.
    func rewound(_ receipt: RewindReceipt, before cut: EntryID) {
        state.expectRewind(to: receipt.conversationId, cut: cut)
    }

    /// Fetches the page before the first held entry (rule 9). One at a time: a call while one is loading starts
    /// nothing. The read is the store's own, so the caller going away doesn't cancel it: the transcript's spinner asks
    /// from a task SwiftUI replaces when the connection changes, and the task that replaces it finds a read on its way
    /// and leaves the page to it. A read that fails after such a second ask is made again, since nothing else would.
    func loadOlder() async {
        if case .loading(let task, _) = olderLoad {
            olderLoad = .loading(task: task, askedAgain: true)
            return
        }
        guard let feed, state.nextCursor != nil else { return }
        isLoadingOlder = true
        let conversation = conversation
        let read = Task { [weak self] in
            while let self, !Task.isCancelled {
                if case .loading(let task, _) = self.olderLoad {
                    self.olderLoad = .loading(task: task, askedAgain: false)
                }
                guard let cursor = self.state.nextCursor else { break }
                do {
                    // The largest page the server gives: half the round trips of its default.
                    let page = try await feed.history(
                        of: conversation, PageQuery(cursor: cursor, limit: HistoryLimits.page))
                    guard !Task.isCancelled else { break }
                    self.state.prepend(page, requestedWith: cursor)
                    self.publish()
                    break
                } catch ServiceError.signedOut {
                    self.signOut()
                    break
                } catch {
                    // Left as it was; the screen asks again when the top of the transcript shows again.
                }
                guard case .loading(_, askedAgain: true) = self.olderLoad else { break }
            }
            self?.isLoadingOlder = false
            self?.olderLoad = .idle
        }
        olderLoad = .loading(task: read, askedAgain: false)
        await read.value
    }

    // MARK: The connection

    private func transition(to next: Transport) {
        nextGeneration += 1
        transport.cancelTasks()
        transport = next
        if connection != next.connection { connection = next.connection }
    }

    private func open(_ resume: StreamResume, phase: Transport.StreamPhase, failures: Int) {
        guard let feed else { return }
        nextGeneration += 1
        transport.cancelTasks()
        let current = nextGeneration
        let events = feed.events(of: conversation, resume: resume)
        let stream = Task { [weak self] in
            do {
                for try await message in events {
                    guard let self, self.isCurrent(current) else { return }
                    self.receive(message, generation: current)
                }
                self?.ended(current, error: nil)
            } catch {
                self?.ended(current, error: error)
            }
        }
        let watchdog = makeWatchdog(generation: current)
        let next = Transport.streaming(
            phase: phase, generation: current, stream: stream, watchdog: watchdog, received: 0, failures: failures)
        transport = next
        if connection != next.connection { connection = next.connection }
    }

    private func isCurrent(_ generation: Int) -> Bool {
        switch transport {
        case .streaming(_, let current, _, _, _, _), .backingOff(let current, _, _): current == generation
        case .idle, .signedOut, .refused: false
        }
    }

    private func receive(_ message: StreamMessage, generation current: Int) {
        guard case .streaming(_, let gen, let stream, let oldWatchdog, let received, let failures) = transport,
            gen == current
        else { return }
        let nextReceived = received + 1
        let nextFailures = nextReceived >= Self.healthyAfter ? 0 : failures
        oldWatchdog.cancel()
        let nextWatchdog = makeWatchdog(generation: current)
        transport = .streaming(
            phase: .live, generation: current, stream: stream, watchdog: nextWatchdog, received: nextReceived,
            failures: nextFailures)
        if connection != .live { connection = .live }

        let next = state.apply(message)
        publish()
        switch next {
        case .proceed: break
        case .reconnect(let resume):
            open(resume, phase: .reconnecting, failures: nextFailures)
        case .switchConversation(let change):
            open(change.resume, phase: .connecting, failures: nextFailures)
        }
    }

    /// Rule 4: restarted on every event; firing means about 30 seconds passed without one.
    private func makeWatchdog(generation current: Int) -> Task<Void, Never> {
        Task { [weak self, clock] in
            do { try await clock.sleep(for: Self.silenceLimit) } catch { return }
            guard let self, case .streaming(_, let gen, _, _, _, let failures) = self.transport, gen == current else {
                return
            }
            self.open(self.state.resume, phase: .reconnecting, failures: failures)
        }
    }

    private func ended(_ current: Int, error: (any Error)?) {
        guard case .streaming(_, let gen, _, _, _, let failures) = transport, gen == current else { return }
        if let error = error as? ServiceError {
            if error == .signedOut { return signOut() }
            if let message = Self.finalRefusal(error) {
                transition(to: .refused(message))
                return
            }
        }
        let delay = Self.backoff[min(failures, Self.backoff.count - 1)]
        let nextFailures = failures + 1
        nextGeneration += 1
        transport.cancelTasks()
        let nextGen = nextGeneration
        let retry = Task { [weak self, clock] in
            do { try await clock.sleep(for: delay) } catch { return }
            guard let self, case .backingOff(let gen, _, let failures) = self.transport, gen == nextGen else { return }
            self.open(self.state.resume, phase: .reconnecting, failures: failures)
        }
        transport = .backingOff(generation: nextGen, retry: retry, failures: nextFailures)
        if connection != .reconnecting { connection = .reconnecting }
    }

    /// A 4xx answer to opening the stream won't change by asking again, except a timeout or a rate limit.
    private static func finalRefusal(_ error: ServiceError) -> String? {
        guard case .api(_, let message, let status) = error, (400..<500).contains(status), status != 408, status != 429
        else { return nil }
        return message
    }

    private func signOut() {
        cancelOlderLoad()
        transition(to: .signedOut)
    }

    private func cancelOlderLoad() {
        if case .loading(let task, _) = olderLoad {
            task.cancel()
            olderLoad = .idle
            isLoadingOlder = false
        }
    }
}

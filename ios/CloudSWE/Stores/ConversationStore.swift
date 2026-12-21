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
    /// The agent's messages the store watched stream, by when they started (`ConversationState.streamed`).
    private(set) var streamed: [EntryID: Date]
    /// A held tool entry's outcome is unknown: the header says the chat is checking.
    private(set) var holdsUncertainTool: Bool
    private(set) var connection: Connection
    private(set) var isLoadingOlder = false
    /// Entries older than the first held one can be fetched.
    private var hasOlder: Bool
    private var conversationID: ConversationID

    @ObservationIgnored private let sessionID: SessionID
    @ObservationIgnored private let feed: (any ConversationFeed)?
    @ObservationIgnored private let clock: any Clock<Duration>
    @ObservationIgnored private var stream: Task<Void, Never>?
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    /// The read of an older page under way, and whether it was asked for again meanwhile.
    @ObservationIgnored private var olderRead: Task<Void, Never>?
    @ObservationIgnored private var olderAskedAgain = false
    /// Bumped on every open and stop, so a callback from an older stream, watchdog or retry does nothing.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var failures = 0
    /// Events the current connection has delivered.
    @ObservationIgnored private var received = 0

    init(feed: any ConversationFeed, conversation: ConversationRef, clock: any Clock<Duration> = ContinuousClock()) {
        self.feed = feed
        self.clock = clock
        sessionID = conversation.session
        let state = ConversationState(conversation: conversation.conversation)
        self.state = state
        (session, entries, live, streamed) = (state.session, state.entries, state.live, state.streamed)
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
        (session, entries, live, streamed) = (state.session, state.entries, state.live, state.streamed)
        (holdsUncertainTool, hasOlder, conversationID) = (state.holdsUncertainTool, false, state.conversation)
        self.connection = connection
    }

    isolated deinit {
        cancelTasks()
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
            // A message is marked streamed only as its entry arrives.
            if streamed != state.streamed { streamed = state.streamed }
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
        switch connection {
        case .idle, .refused: break
        case .connecting, .live, .reconnecting, .signedOut: return
        }
        connection = .connecting
        failures = 0
        open(state.resume)
    }

    /// Drops the connection and opens a new one now, resuming from what is held (rules 6 and 8), with the backoff
    /// reset. For when the old one can't be trusted or a wait is pointless: the network changed, the app came back
    /// to the foreground while a retry was waiting, or a request found the chat moved to another conversation. Does
    /// nothing while stopped, so a chat that isn't on screen stays closed.
    func reconnect() {
        guard feed != nil else { return }
        switch connection {
        case .connecting, .live, .reconnecting: break
        case .idle, .refused, .signedOut: return
        }
        failures = 0
        connection = .reconnecting
        open(state.resume)
    }

    /// The app came back to the foreground. A stopped store stays stopped (`start()` is the screen's to call), a live
    /// one is left alone, and one waiting out a backoff tries at once instead of finishing the wait.
    func foregrounded() {
        guard connection == .reconnecting, retry != nil else { return }
        reconnect()
    }

    /// Closes the stream, as when the app goes to the background. What is held stays.
    func stop() {
        guard connection != .signedOut else { return }
        cancelTasks()
        connection = .idle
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
        if olderRead != nil {
            olderAskedAgain = true
            return
        }
        guard let feed, state.nextCursor != nil else { return }
        isLoadingOlder = true
        let conversation = conversation
        let read = Task {
            repeat {
                olderAskedAgain = false
                guard let cursor = state.nextCursor else { break }
                do {
                    // The largest page the server gives: half the round trips of its default.
                    let page = try await feed.history(of: conversation, PageQuery(cursor: cursor, limit: HistoryLimits.page))
                    state.prepend(page, requestedWith: cursor)
                    publish()
                    break
                } catch ServiceError.signedOut {
                    signOut()
                    break
                } catch {
                    // Left as it was; the screen asks again when the top of the transcript shows again.
                }
            } while olderAskedAgain
            isLoadingOlder = false
            olderRead = nil
        }
        olderRead = read
        await read.value
    }

    // MARK: The connection

    private func open(_ resume: StreamResume) {
        guard let feed else { return }
        cancelTasks()
        received = 0
        let current = generation
        let events = feed.events(of: conversation, resume: resume)
        stream = Task { [weak self] in
            do {
                for try await message in events {
                    guard let self, self.generation == current else { return }
                    self.receive(message)
                }
                self?.ended(current, error: nil)
            } catch {
                self?.ended(current, error: error)
            }
        }
        watch(current)
    }

    private func receive(_ message: StreamMessage) {
        connection = .live
        received += 1
        if received >= Self.healthyAfter { failures = 0 }
        watch(generation)
        let next = state.apply(message)
        publish()
        switch next {
        case .proceed: break
        case .reconnect(let resume):
            connection = .reconnecting
            open(resume)
        case .switchConversation(let change):
            connection = .connecting
            open(change.resume)
        }
    }

    /// Rule 4: restarted on every event; firing means about 30 seconds passed without one.
    private func watch(_ current: Int) {
        watchdog?.cancel()
        watchdog = Task { [weak self, clock] in
            do { try await clock.sleep(for: Self.silenceLimit) } catch { return }
            guard let self, self.generation == current else { return }
            self.connection = .reconnecting
            self.open(self.state.resume)
        }
    }

    private func ended(_ current: Int, error: (any Error)?) {
        guard generation == current else { return }
        if let error = error as? ServiceError {
            if error == .signedOut { return signOut() }
            if let message = Self.finalRefusal(error) {
                cancelTasks()
                connection = .refused(message)
                return
            }
        }
        cancelTasks()
        connection = .reconnecting
        let delay = Self.backoff[min(failures, Self.backoff.count - 1)]
        failures += 1
        let next = generation
        retry = Task { [weak self, clock] in
            do { try await clock.sleep(for: delay) } catch { return }
            guard let self, self.generation == next else { return }
            self.open(self.state.resume)
        }
    }

    /// A 4xx answer to opening the stream won't change by asking again, except a timeout or a rate limit.
    private static func finalRefusal(_ error: ServiceError) -> String? {
        guard case .api(_, let message, let status) = error, (400..<500).contains(status), status != 408, status != 429
        else { return nil }
        return message
    }

    private func signOut() {
        cancelTasks()
        connection = .signedOut
    }

    private func cancelTasks() {
        generation += 1
        stream?.cancel()
        watchdog?.cancel()
        retry?.cancel()
        stream = nil
        watchdog = nil
        retry = nil
    }
}
